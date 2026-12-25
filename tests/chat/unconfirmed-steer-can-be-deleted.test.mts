// A message sent while the agent works, which nobody could confirm, stood with "Not confirmed yet. Send again"
// and no "⋯": it could not be deleted, and it came back after a restart.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import { createAgentChatSubmitEntryActions, createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import type { SteerClientRecord } from "../../lib/agent/codevalancheSteerClientOutboxContract.ts"

const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { createAgentChatSteerPresentation } = await import("../../app/studio/_components/containers/agentChatSteerPresentation.ts")
const { buildCodevalancheStudioComposerFollowUpNotice } = await import("../../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts")
type Receipts = import("../../app/studio/_components/containers/agentChatComposerSteerReceiptState.ts").AgentChatComposerSteerAttemptsByConversation

const KEY = "ws:conv", RUN = "run_1"

/** One window on the saved outbox every window shares. The server never confirms or denies anything. */
function openWindow(records: Map<string, SteerClientRecord>, conversationId = "conv") {
  const shown: string[] = [], actionsAsked: string[] = []
  const gate: { hold: Promise<void> | null; answer?: unknown } = { hold: null }
  const runtime = createAgentChatSteerUiRuntime({
    storage: {
      async change(key, update) { const value = update(records.get(key) ?? null); records.set(key, structuredClone(value)); return structuredClone(value) },
      async read(key) { return structuredClone(records.get(key) ?? null) },
      async page() { return { records: structuredClone([...records.values()]), next: null } },
      async remove(key) { records.delete(key) },
    },
    fetchImpl: async (_url, init) => {
      actionsAsked.push(JSON.parse(String(init!.body)).action ?? "send")
      await gate.hold
      if (gate.answer) return Response.json(gate.answer)
      return Response.json({ ok: false, error: "steer_delivery_indeterminate" }, { status: 503 })
    },
    current: () => ({
      identity: { authorityKey: "a", tenantId: "t", userId: "u", workspaceId: "ws", conversationId, runId: RUN, turnId: null, harnessId: "codex", driverId: "codex", accountKey: "acc", modelId: "m" },
      conversationKey: `ws:${conversationId}`, canUseRun: runId => runId === RUN,
      captureContent: () => ({ revision: "r", isContentCurrent: () => true }),
      readComposer: () => ({ agentPrompt: "", localEntries: [] }), project: () => undefined, changePrompt: () => undefined,
      keepUnconfirmed: attempt => { shown.push(attempt.messageId) }, rememberPending: () => undefined, forgetPending: () => undefined, onUnknown: () => undefined,
    }),
  })
  const sends = () => actionsAsked.filter(action => action !== "reconcile").length
  return { runtime, shown, sends, lookups: () => actionsAsked.length - sends(), gate }
}

test("Delete closes the saved record: it is not shown after a restart, and another window cannot send it a second time", async () => {
  const records = new Map<string, SteerClientRecord>()
  const attempt = { runId: RUN, messageId: "m-restart", message: "also run the linter" }
  const first = openWindow(records)
  assert.equal(await first.runtime.submit(attempt), "indeterminate")
  const other = openWindow(records)
  await other.runtime.recover()
  assert.deepEqual(other.shown, ["m-restart"], "before Delete it stands in every window")

  await first.runtime.letGo(attempt)
  assert.deepEqual([...records.values()].map(record => record.phase), ["withdrawn"])
  assert.equal(await other.runtime.submit(attempt, { resend: true }), "indeterminate", "not sent, and not handed to the queue")
  assert.equal(other.sends(), 0)
  const restarted = openWindow(records)
  await restarted.runtime.recover()
  assert.deepEqual(restarted.shown, [])
})

test("Delete pressed while a return to the conversation is still asking about the message: it does not come back", async () => {
  const records = new Map<string, SteerClientRecord>()
  const attempt = { runId: RUN, messageId: "m-asking", message: "and the README" }
  assert.equal(await openWindow(records, "asking").runtime.submit(attempt), "indeterminate")
  const back = openWindow(records, "asking")
  let answer = () => {}
  back.gate.hold = new Promise<void>(resolve => { answer = resolve })
  const recovering = back.runtime.recover()
  while (back.lookups() === 0) await new Promise(resolve => setImmediate(resolve))
  const deleting = back.runtime.letGo(attempt)
  answer()
  await Promise.all([recovering, deleting])
  assert.deepEqual(back.shown, [])
})

test("an unconfirmed message offers Delete with Send again; Delete takes its bubble and sends nothing", async () => {
  let receipts: Receipts = new Map()
  const removed: string[] = [], letGo: string[] = [], queued: string[] = []
  let sends = 0
  const checks: (() => void)[] = []
  const box = { value: "check the tests too" }
  const dispatch = (_key: string, action: { type: string; prompt?: string; entryIds?: readonly string[] }) => {
    if (action.type === "chat/setPrompt") box.value = action.prompt ?? ""
    if (action.type === "chat/removeLocalEntries") removed.push(...action.entryIds ?? [])
  }
  const chat = { ...createAgentChatSubmitFixture().entryPorts.chat, isRunningAgent: true, get agentPrompt() { return box.value } }
  const fixture = createAgentChatSubmitFixture({
    ports: { dispatchChatActionForConversation: dispatch as never },
    followUp: { chatInputRef: { current: box as never }, getConversationChatState: () => chat as never,
      handleQueueAgentPrompt: async (_form, words) => { queued.push(words ?? ""); return true } },
    entry: {
      chat: chat as never, chatInputRef: { current: box as never }, agentChatRunActivity: { isRunning: true }, selectedHarnessId: "codex",
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      readLiveRun: () => ({ isRunning: true, runId: RUN }),
      readNativePermissionForSubmit: () => ({ contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } }) as never,
      steerRunningAgent: async () => { sends += 1; return "indeterminate" },
      scheduleSteerRecheck: run => { checks.push(run) },
      letGoOfSteer: attempt => { letGo.push(attempt.messageId) },
      steerPresentation: createAgentChatSteerPresentation({ conversationKey: KEY, conversationId: "conv", modelId: "m", chatInputRef: { current: box },
        getConversationChatState: () => ({ agentPrompt: box.value, localEntries: [] }), dispatchChatActionForConversation: dispatch as never,
        patchStoredComposerDraft: () => undefined, setReceipts: update => { receipts = update(receipts) } }),
    },
  })
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)) }
  await createAgentChatSubmitEntryActions(fixture.entryPorts).handleRunAgentLoop({ preventDefault() {} } as never, null)
  assert.equal(receipts.get(KEY)?.[0]?.discard, undefined, "nothing to press while the Studio still asks by itself")
  while (checks.length) { checks.shift()!(); await settle() }

  const receipt = buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: false, capability: null, steers: receipts.get(KEY) })!.sent[0]!
  assert.equal(typeof receipt.retry, "function")
  assert.equal(typeof receipt.discard, "function")
  const sentBefore = sends
  receipt.discard!()
  await settle()
  assert.equal(receipts.has(KEY), false)
  assert.deepEqual(removed, [`desktop-run-steer:${RUN}:${receipt.messageId}`])
  assert.deepEqual(letGo, [receipt.messageId])
  assert.deepEqual([sends, queued, box.value], [sentBefore, [], ""])
})

for (const answer of ["refused", "indeterminate"] as const) test(`Delete pressed while a check is still on its way: an answer "${answer}" neither queues the message nor brings it back`, async () => {
  let receipts: Receipts = new Map()
  const queued: string[] = [], checks: (() => void)[] = []
  const box = { value: `answer ${answer}` }
  const dispatch = (_key: string, action: { type: string; prompt?: string }) => { if (action.type === "chat/setPrompt") box.value = action.prompt ?? "" }
  const chat = { ...createAgentChatSubmitFixture().entryPorts.chat, isRunningAgent: true, get agentPrompt() { return box.value } }
  let sent: { runId: string; messageId: string; message: string } | null = null
  let answerCheck: (value: "refused" | "indeterminate") => void = () => {}
  const fixture = createAgentChatSubmitFixture({
    ports: { dispatchChatActionForConversation: dispatch as never },
    followUp: { chatInputRef: { current: box as never }, getConversationChatState: () => chat as never,
      handleQueueAgentPrompt: async (_form, words) => { queued.push(words ?? ""); return true } },
    entry: {
      chat: chat as never, chatInputRef: { current: box as never }, agentChatRunActivity: { isRunning: true }, selectedHarnessId: "codex",
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      readLiveRun: () => ({ isRunning: true, runId: RUN }),
      readNativePermissionForSubmit: () => ({ contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } }) as never,
      steerRunningAgent: async (attempt, options) => {
        sent = attempt
        return options?.resend ? await new Promise(resolve => { answerCheck = resolve }) : "indeterminate"
      },
      scheduleSteerRecheck: run => { checks.push(run) }, letGoOfSteer: () => undefined,
      steerPresentation: createAgentChatSteerPresentation({ conversationKey: KEY, conversationId: "conv", modelId: "m", chatInputRef: { current: box },
        getConversationChatState: () => ({ agentPrompt: box.value, localEntries: [] }), dispatchChatActionForConversation: dispatch as never,
        patchStoredComposerDraft: () => undefined, setReceipts: update => { receipts = update(receipts) } }),
    },
  })
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)) }
  const actions = createAgentChatSubmitEntryActions(fixture.entryPorts)
  await actions.handleRunAgentLoop({ preventDefault() {} } as never, null)
  // The turn ended or the person came back to the conversation: the recovery offers Delete while the checks still run
  // (AgentChatContainer keepUnconfirmed -> discardUnconfirmedSteer), and the next check leaves.
  checks.shift()!(); await settle()
  actions.discardUnconfirmedSteer(sent!)
  answerCheck(answer); await settle()
  assert.deepEqual(queued, [], "a deleted message is never sent by itself")
  assert.equal(receipts.has(KEY), false, "and its bubble does not come back")
  assert.equal(checks.length, 0)
})

test("a refusal that arrives after Delete does not free the message for the queue, here or in another window", async () => {
  const records = new Map<string, SteerClientRecord>()
  const attempt = { runId: RUN, messageId: "m-late", message: "late refusal" }
  const sha = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex")
  const scope = { tenantId: "t", userId: "u", workspaceId: "ws", conversationId: "late", runId: RUN, intentId: attempt.messageId }
  const refusal = { receipt: { format: "codevalanche.steer_receipt.v1", scope, key: sha(scope), bodySha256: sha({ message: attempt.message, materials: [] }), message: attempt.message, materials: [],
    attemptId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", phase: "refused", createdAt: "2026-12-23T00:00:00.000Z", native: null, refusal: "steer_run_ended", projection: "pending" } }
  const window = openWindow(records, "late")
  assert.equal(await window.runtime.submit(attempt), "indeterminate")
  let answer = () => {}
  window.gate.hold = new Promise<void>(resolve => { answer = resolve })
  window.gate.answer = refusal
  const before = window.lookups(), checking = window.runtime.submit(attempt, { resend: true })
  while (window.lookups() === before) await new Promise(resolve => setImmediate(resolve))
  await window.runtime.letGo(attempt)
  answer()
  assert.equal(await checking, "indeterminate")
  assert.deepEqual([...records.values()].map(record => record.phase), ["withdrawn"])
  assert.equal(await openWindow(records, "late").runtime.submit(attempt), "indeterminate")
})
