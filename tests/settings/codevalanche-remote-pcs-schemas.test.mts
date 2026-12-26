/**
 * Several PCs, part 4: the TypeScript guards read the same corpus the Rust
 * validator reads (desktop/src-tauri/tests/remote-pcs-result-parity.json), so
 * the renderer and the shell cannot drift apart on what may cross.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_HOST_REMOTE_PCS_SCHEMA_IDS, isCodevalancheDesktopHostRemotePcsCheckOutcome, isCodevalancheDesktopHostRemotePcsConnectAnswer, isCodevalancheDesktopHostRemotePcsConversationsResult, isCodevalancheDesktopHostRemotePcsListOutcome, isCodevalancheDesktopHostRemotePcsWriteAnswer, isCodevalancheDesktopHostRemotePcsForgetResult, isCodevalancheDesktopHostRemotePcsStartAnswer, isCodevalancheDesktopHostRemotePcsFollowResult, isCodevalancheDesktopHostRemotePcsPendingResult, CODEVALANCHE_REMOTE_PCS_REQUEST_GUARDS } from "../../lib/desktop/host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES } from "../../lib/desktop/codevalancheDesktopHostContract.ts"
import { createCodevalancheRemotePcsClient } from "../../lib/desktop/codevalancheRemotePcs.ts"

const { isCodevalancheDesktopHostRemotePcsConnectRequest, isCodevalancheDesktopHostRemotePcsRenameRequest, isCodevalancheDesktopHostRemotePcsStartCommand, isCodevalancheDesktopHostRemotePcsSendRequest, isCodevalancheDesktopHostRemotePcsQuestionCommand } = CODEVALANCHE_REMOTE_PCS_REQUEST_GUARDS

const repoRoot = path.resolve(import.meta.dirname, "..", "..")
const corpus = JSON.parse(readFileSync(path.join(repoRoot, "desktop/src-tauri/tests/remote-pcs-result-parity.json"), "utf8")) as Record<string, unknown[]>

const GUARDS: Record<string, (value: unknown) => boolean> = {
  List: isCodevalancheDesktopHostRemotePcsListOutcome,
  Connect: isCodevalancheDesktopHostRemotePcsConnectAnswer,
  Check: isCodevalancheDesktopHostRemotePcsCheckOutcome,
  Conversation: isCodevalancheDesktopHostRemotePcsConversationsResult,
  Write: isCodevalancheDesktopHostRemotePcsWriteAnswer,
  Follow: isCodevalancheDesktopHostRemotePcsFollowResult,
  Pending: isCodevalancheDesktopHostRemotePcsPendingResult,
  Forget: isCodevalancheDesktopHostRemotePcsForgetResult,
  Start: isCodevalancheDesktopHostRemotePcsStartAnswer,
}

test("every corpus result is accepted or refused exactly as the shell does", () => {
  for (const [name, guard] of Object.entries(GUARDS)) {
    const valid = corpus[`valid${name}Results`], invalid = corpus[`invalid${name}Results`]
    assert.ok(valid?.length && invalid?.length, name)
    valid.forEach((value, index) => assert.equal(guard(value), true, `valid${name}Results[${index}]`))
    invalid.forEach((value, index) => assert.equal(guard(value), false, `invalid${name}Results[${index}]`))
  }
  for (const [name, guard] of [
    ["Rename", isCodevalancheDesktopHostRemotePcsRenameRequest],
    ["Connect", isCodevalancheDesktopHostRemotePcsConnectRequest],
    ["Send", isCodevalancheDesktopHostRemotePcsSendRequest],
    ["AnswerQuestion", isCodevalancheDesktopHostRemotePcsQuestionCommand],
    ["Start", isCodevalancheDesktopHostRemotePcsStartCommand],
  ] as const) {
    corpus[`valid${name}Requests`].forEach((value, index) => assert.equal(guard(value), true, `valid${name}Requests[${index}]`))
    corpus[`invalid${name}Requests`].forEach((value, index) => assert.equal(guard(value), false, `invalid${name}Requests[${index}]`))
  }
})

test("the fifteen methods are published commands with their own schemas", () => {
  const capabilities = new Map(CODEVALANCHE_DESKTOP_HOST_CAPABILITIES.map((entry) => [entry.path, entry]))
  const expected = {
    "remotePcs.list": "read", "remotePcs.check": "read", "remotePcs.readConversations": "read", "remotePcs.connect": "write", "remotePcs.rename": "write", "remotePcs.forget": "write",
    "remotePcs.send": "write", "remotePcs.stop": "write", "remotePcs.answerApproval": "write", "remotePcs.answerQuestion": "write",
    "remotePcs.followRun": "read", "remotePcs.pendingCommands": "read", "remotePcs.resend": "write", "remotePcs.discard": "write",
    "remotePcs.startRun": "write",
  }
  assert.deepEqual(Object.keys(CODEVALANCHE_DESKTOP_HOST_REMOTE_PCS_SCHEMA_IDS).sort(), Object.keys(expected).sort())
  for (const [method, mutability] of Object.entries(expected)) {
    assert.equal(capabilities.get(method)?.kind, "command", method)
    assert.equal(capabilities.get(method)?.mutability, mutability, method)
  }
})

test("a result that leaks a secret never reaches a component: the client turns it into one closed word", async () => {
  const leak = { ok: true, enabled: true, pcs: [{ id: "0123456789abcdef", name: "Birou", state: "connected", route: "home", deviceSecret: "x" }] }
  const client = createCodevalancheRemotePcsClient({
    list: async () => leak, connect: async () => { throw new Error("ipc") }, check: async () => leak,
    rename: async () => ({ ok: true }), forget: async () => ({ ok: true }), readConversations: async () => leak,
    send: async () => ({ ok: true, commandId: "cmd_0123456789", replayed: false, body: { workspaceRoot: "C:\\x" } }),
    followRun: async () => ({ ok: true, runId: "run_1", answer: "", approval: { approvalId: "a", allowAlways: false, cwd: "C:\\x" }, question: null, ended: null }),
  } as never)
  assert.deepEqual(await client.send("0123456789abcdef", "c1", "hi"), { ok: false, error: "remote_pcs_result_invalid" })
  assert.deepEqual(await client.followRun("0123456789abcdef", "run_1"), { ok: false, error: "remote_pcs_result_invalid" })
  assert.deepEqual(await client.list(), { ok: false, error: "remote_pcs_result_invalid" })
  assert.deepEqual(await client.connect("cva-pair:x"), { ok: false, error: "remote_pcs_result_invalid" })
})

test("a long command waiting for an answer crosses whole", () => {
  const command = `echo ${"a".repeat(9_000)} && rm -rf build`
  const view = { ok: true, runId: "run_1", answer: "", approval: { approvalId: "ap_1", allowAlways: false, command }, question: null, ended: null }
  assert.equal(isCodevalancheDesktopHostRemotePcsFollowResult(view), true)
})
