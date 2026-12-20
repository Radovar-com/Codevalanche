import assert from "node:assert/strict"
import test from "node:test"

import {
  createDeepseekHarnessAcpClient,
  projectDeepseekHarnessPermissionMode,
} from "../../lib/desktop/deepseekHarnessExternalAgentProvider.ts"
import { assertCodevalancheHarnessSelectable, findCodevalancheHarness } from "../../lib/ai/codevalancheHarnessRegistry.ts"

/**
 * WP-5. A local model had no way to run.
 *
 * `0de444e14` retired Codevalanche's internal agent loop for native CLIs. A local
 * model is not a native CLI, so it lost its executor in the same commit: the
 * harness registry still declared `deepseek-harness` — the only harness carrying
 * a `localDispatchProviderId` — but marked it `integration_blocked`, and
 * `lib/desktop/deepseekHarnessExternalAgentProvider.ts` was deleted outright.
 *
 * Codevalanche was at least honest about it: selecting the local harness refused by
 * name rather than failing silently. These tests pin the wiring that replaces
 * that refusal, and — more importantly — pin the ONE thing the restored provider
 * must not bring back with it.
 */

test("the local harness is selectable, not refused as an unwired integration", () => {
  const descriptor = assertCodevalancheHarnessSelectable("deepseek-harness")
  assert.equal(descriptor.integration, "integrated")
  // It stays the harness that owns the local route: that is why it is the one
  // being wired, rather than a new universal local provider being invented.
  assert.equal(descriptor.bindings.localDispatchProviderId, "deepseek-harness-local")
  assert.equal(descriptor.localWireProtocol, "chat_completions")
})

test("an unwired harness is still refused — this does not open the gate for everything", () => {
  // `grok` has no executor either. Flipping deepseek must not have flipped the
  // meaning of the flag, or the refusal stops protecting anything.
  assert.equal(findCodevalancheHarness("grok")?.integration, "integration_blocked")
  assert.throws(
    () => assertCodevalancheHarnessSelectable("grok"),
    // The CODE, not the sentence: the message names the harness and would
    // match for the wrong reason.
    (error: unknown) => (error as { code?: string }).code === "harness_integration_blocked",
  )
})

test("the harness's OWN permission question reaches the native approval contract", async () => {
  // The load-bearing test. The deleted provider answered
  // `session/request_permission` from a STATIC mode — allow in edit/full,
  // reject in read-only — so the user was never asked. Restoring it unchanged
  // would have re-introduced an auto-approver underneath the native contract
  // that Allow once / Deny exists to enforce, and it would have done so on the
  // one path where the model is untrusted local weights.
  //
  // The harness still owns the question. Codevalanche owns only the answer, and the
  // answer must come from a real decision.
  const asked: Array<{ scope: string; method: string }> = []
  const written: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: (line) => written.push(line),
    onAssistantText: () => {},
    resolvePermission: async (question) => {
      asked.push({ scope: question.scope, method: question.method })
      return "deny"
    },
  })

  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "session/request_permission",
    params: {
      options: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
      toolCall: { title: "Write src/main.ts", kind: "edit" },
    },
  })}\n`)

  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(asked.length, 1, "the question must be asked, not answered from a mode")
  const answer = written.map((line) => JSON.parse(line)).find((frame) => frame.id === 7)
  assert.ok(answer, "the harness must receive an answer to its request")
  assert.equal(
    answer.result.outcome.optionId,
    "reject_once",
    "a denied decision must select the harness's own reject option",
  )
})

test("an allowed decision selects the harness's own allow option", async () => {
  const written: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: (line) => written.push(line),
    onAssistantText: () => {},
    resolvePermission: async () => "allow_once",
  })
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "session/request_permission",
    params: { options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  const answer = written.map((line) => JSON.parse(line)).find((frame) => frame.id === 3)
  assert.equal(answer?.result.outcome.optionId, "allow_once")
})

test("allow_session is never selectable from this path", async () => {
  // #56 (owner, 11 Oct 2026): `allow_session` (the card's or the phone's "allow
  // always") becomes a harness's OWN always-answer only where that harness is
  // known to offer one. The pinned DeepSeek Harness asks with one-shot choices
  // only, so this adapter maps no ACP `allow_always`: even a frame that lists
  // one gets the single allow it can honour, never a standing grant.
  const written: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: (line) => written.push(line),
    onAssistantText: () => {},
    resolvePermission: async () => "allow_session",
  })
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 5,
    method: "session/request_permission",
    params: { options: [{ optionId: "allow_always", kind: "allow_always" }, { optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  const answer = written.map((line) => JSON.parse(line)).find((frame) => frame.id === 5)
  assert.equal(
    answer?.result.outcome.optionId,
    "allow_once",
    "a session-wide grant must degrade to a single allow, never to allow_always",
  )
})

test("a resolver that throws denies, and the harness is told so", async () => {
  // Fail closed. A cancelled run rejects the pending approval; the harness must
  // get an answer rather than hang, and that answer must not be permission.
  const written: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: (line) => written.push(line),
    onAssistantText: () => {},
    resolvePermission: async () => {
      throw new Error("native_approval_cancelled")
    },
  })
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "session/request_permission",
    params: { options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  const answer = written.map((line) => JSON.parse(line)).find((frame) => frame.id === 9)
  assert.ok(answer, "the harness must not be left waiting")
  assert.notEqual(answer.result.outcome.optionId, "allow_once", "a failed approval is not an allow")
})

test("the permission mode still projects onto the harness's own sandbox policy", () => {
  // Codevalanche keeps setting the harness's sandbox mode — that part was always
  // right. What it stops doing is pre-answering the questions the sandbox raises.
  assert.equal(projectDeepseekHarnessPermissionMode("full").dshPermissionMode, "danger-full-access")
  assert.equal(projectDeepseekHarnessPermissionMode("edit").dshPermissionMode, "workspace-write")
  assert.equal(projectDeepseekHarnessPermissionMode(undefined).dshPermissionMode, "read-only")
})

test("when the harness offers NO one-time allow, Codevalanche grants nothing at all", async () => {
  // The hole this closes: matching an allow loosely would pick `allow_always`
  // whenever the harness omitted `allow_once`, turning one Allow once into a
  // standing grant for the rest of the session — a policy the user never made.
  // There is no safe widening, so the answer is `cancelled`: the harness keeps
  // its own default and nothing was granted.
  const written: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: (line) => written.push(line),
    onAssistantText: () => {},
    resolvePermission: async () => "allow_once",
  })
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 11,
    method: "session/request_permission",
    params: { options: [{ optionId: "allow_always", kind: "allow_always" }, { optionId: "reject_once", kind: "reject_once" }] },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  const answer = written.map((line) => JSON.parse(line)).find((frame) => frame.id === 11)
  assert.equal(answer?.result.outcome.outcome, "cancelled", "an absent one-time allow must not widen to allow_always")
  assert.equal(answer?.result.outcome.optionId, undefined)
})

test("a refusal may fall back to a standing reject — denying more is still denying", async () => {
  // The asymmetry is deliberate and worth pinning so nobody "fixes" it into
  // symmetry: erring broad is unsafe for allow and safe for deny.
  const written: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: (line) => written.push(line),
    onAssistantText: () => {},
    resolvePermission: async () => "deny",
  })
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 13,
    method: "session/request_permission",
    params: { options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_always", kind: "reject_always" }] },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  const answer = written.map((line) => JSON.parse(line)).find((frame) => frame.id === 13)
  assert.equal(answer?.result.outcome.optionId, "reject_always")
})

test("the approval carries WHAT is being approved, not just that something is", async () => {
  // An approval dialog reading only "Use a tool" is a rubber stamp. ACP carries
  // the tool's own input and the paths it will touch; both are relayed.
  const seen: Array<{ commandPreview?: string; title: string }> = []
  const client = createDeepseekHarnessAcpClient({
    write: () => {},
    onAssistantText: () => {},
    resolvePermission: async (question) => {
      seen.push({ title: question.title, ...(question.commandPreview ? { commandPreview: question.commandPreview } : {}) })
      return "deny"
    },
  })
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 17,
    method: "session/request_permission",
    params: {
      options: [{ optionId: "reject_once", kind: "reject_once" }],
      toolCall: {
        title: "Write two files",
        kind: "edit",
        rawInput: { content: "export const x = 1" },
        locations: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
      },
    },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.title, "Write two files")
  assert.match(seen[0]?.commandPreview ?? "", /src\/a\.ts, src\/b\.ts/, "the paths must reach the decision")
  assert.match(seen[0]?.commandPreview ?? "", /export const x = 1/, "the tool input must reach the decision")
})

test("the approval preview is bounded at 2,000 characters, like the Claude Code and ZCode cards", async () => {
  const seen: string[] = []
  const client = createDeepseekHarnessAcpClient({
    write: () => {},
    onAssistantText: () => {},
    resolvePermission: async (question) => {
      seen.push(question.commandPreview ?? "")
      return "deny"
    },
  })
  const content = `export const big = ${"one line of code; ".repeat(1_000)}`
  client.acceptChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 19,
    method: "session/request_permission",
    params: {
      options: [{ optionId: "reject_once", kind: "reject_once" }],
      toolCall: { title: "Write a large file", kind: "edit", rawInput: { content } },
    },
  })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.length, 2_000, "one enormous argument cannot push the decision off the card")
  assert.ok(seen[0]?.startsWith('{"content":"export const big = one line of code; '), "the bounded preview still starts with the tool input")
})
