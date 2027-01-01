import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { resolveAgentChatAnnotatedTurnDelivery, resolveAgentChatFailedRunHeldMessages } from "../../app/studio/_components/containers/agentChatHeldRunQueueDelivery.ts"
import type { StudioChatRunPromptDraft } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"
import type { StudioQueuedSteerAnswer } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import type { StudioAction } from "../../app/studio/_state/studioReducer.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// 1.1.69.4 (owner, 16 Nov 2026): while a run failed the owner sent "mai rulezi?" and
// "de ce te-ai oprit?". The queue held both behind the failure ("Waiting: an earlier
// message failed"); a new turn then started and worked, and both stayed held for good.
// As in the CLI: once a new turn runs, the held messages go to it and the agent reads
// them at its next step (Steer). With Queue they wait for that turn's end, as queued.

function held(id: string, body: string, extra: Partial<StudioChatRunPromptDraft> = {}): StudioChatRunPromptDraft {
  return { id, body, createdAt: "2026-11-16T07:40:00.000Z", attachments: [], modelId: "claude-sonnet", queueDelivery: { state: "paused", pauseReason: "previous_failed" }, ...extra } as StudioChatRunPromptDraft
}

const base = {
  isRunningAgent: true, runId: "run_new", followUpBehavior: "steer" as const, steerSupported: true, runningModelId: "claude-sonnet",
  queuedPrompts: [held("p1", "mai rulezi?"), held("p2", "de ce te-ai oprit?")], attempted: new Set<string>(),
}

test("a new live turn takes the messages held behind the failed run, first one first", () => {
  assert.deepEqual(resolveAgentChatFailedRunHeldMessages(base), { kind: "steer", key: "run_new\u0000p1", promptId: "p1", runId: "run_new" })
  assert.deepEqual(resolveAgentChatFailedRunHeldMessages({ ...base, queuedPrompts: [held("p2", "de ce te-ai oprit?")] }),
    { kind: "steer", key: "run_new\u0000p2", promptId: "p2", runId: "run_new" }, "then the next, in the order they were sent")
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, attempted: new Set(["run_new\u0000p1"]) }), null, "one attempt per row and run, never a loop")
})

test("with Queue, or a message the live turn cannot take, the held messages wait for the turn's end as queued", () => {
  assert.deepEqual(resolveAgentChatFailedRunHeldMessages({ ...base, followUpBehavior: "queue" }), { kind: "resume", key: "run_new\u0000resume" })
  for (const [label, change] of [
    ["files", { queuedPrompts: [held("p1", "see this", { attachments: [{ id: "a" }] as never })] }],
    ["a session command", { queuedPrompts: [held("p1", "/compact")] }],
    ["another model", { runningModelId: "gpt-5" }],
    ["no live input", { steerSupported: false }],
  ] as const) {
    assert.deepEqual(resolveAgentChatFailedRunHeldMessages({ ...base, ...change }), { kind: "resume", key: "run_new\u0000resume" }, label)
  }
})

test("a message with files goes in where the agent takes them", () => {
  const queuedPrompts = [held("p1", "see this", { attachments: [{ id: "a", status: "ready" }] as never })]
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, queuedPrompts, filesGoLive: true })?.kind, "steer")
  const uploading = [held("p1", "see this", { attachments: [{ id: null, status: "uploading" }] as never })]
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, queuedPrompts: uploading, filesGoLive: true })?.kind, "resume")
})

test("an annotated message sent with Steer goes to the working agent, in its turn", () => {
  const row = (id: string, extra: Partial<StudioChatRunPromptDraft> = {}) => held(id, "make it blue", { queueDelivery: { state: "queued" }, attachments: [{ id: "a", status: "ready" }] as never, ...extra })
  const sent = { ...base, filesGoLive: true, queuedPrompts: [row("p1")], asked: new Set(["p1"]) }
  assert.equal(resolveAgentChatAnnotatedTurnDelivery(sent), "p1")
  for (const [label, change] of [
    ["Queue", { followUpBehavior: "queue" }], ["an agent that takes no files live", { filesGoLive: false }],
    ["another row before it", { queuedPrompts: [row("p0"), row("p1")] }], ["a message nobody asked to send now", { asked: new Set<string>() }],
    ["the queue is held", { queuedPrompts: [row("p1", { queueDelivery: { state: "paused", pauseReason: "stopped" } })] }],
    ["no live turn", { isRunningAgent: false }], ["another model", { runningModelId: "gpt-5" }],
  ] as const) assert.equal(resolveAgentChatAnnotatedTurnDelivery({ ...sent, ...change } as never), null, label)
})

test("nothing moves without a live turn, after the person's own Stop, or when the head is not held by a failure", () => {
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, isRunningAgent: false }), null)
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, runId: null }), null)
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, queuedPrompts: [held("p1", "x", { queueDelivery: { state: "paused", pauseReason: "stopped" } })] }), null,
    "a Stop is the person's: those wait for their Resume or Retry")
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, queuedPrompts: [held("p1", "x", { queueDelivery: { state: "queued" } })] }), null)
  assert.equal(resolveAgentChatFailedRunHeldMessages({ ...base, queuedPrompts: [] }), null)
})

test("the chat container hands the held messages over through the queue's own Steer and Resume", () => {
  const container = fs.readFileSync("app/studio/_components/containers/useAgentChatDelivery.ts", "utf8")
  const at = container.indexOf("useAgentChatQueuedRowsIntoLiveRun({")
  assert.ok(at > 0, "the container wires the live-run hand-over")
  const call = container.slice(at, container.indexOf("\n", at))
  assert.match(call, /followUpBehavior: followUpCapability\.effectiveBehavior/u)
  assert.match(call, /steer: handleSteerQueuedPrompt/u)
  assert.match(call, /resume: queueAuthority\.resumeHeld/u)
  assert.match(container, /const \{ handleSteerQueuedPrompt, handleDecideQueuedSteer \} = createAgentChatQueuedSteerActions\(/u)
  const hook = fs.readFileSync("app/studio/_components/containers/useAgentChatQueuedRowsIntoLiveRun.ts", "utf8")
  assert.match(hook, /resolveAgentChatFailedRunHeldMessages\(/u)
  assert.match(hook, /status === "refused" \|\| status === "unavailable"\) resume\(\)/u, "a refused Steer falls back to waiting for the turn's end")
})

test("queued Steer projects only accepted deliveries and leaves unknown outcomes for an explicit decision", async () => {
  const { createAgentChatQueuedSteerActions } = await import("../../app/studio/_components/containers/agentChatFollowUpQueueActions.ts")
  const calls: string[][] = []
  const actions: Array<{ conversationKey: string; action: StudioAction }> = []
  const notices: Array<{ kind: string; presentation?: string }> = []
  let runId: string | null = null
  const createdAt = "2026-11-16T07:42:00.000Z"
  const queued = held("p1", "from the live snapshot")
  const result = (status: StudioQueuedSteerAnswer["status"], body: string | null = null): StudioQueuedSteerAnswer =>
    ({ status, body, reason: null, messageId: null, createdAt })
  const handlers = createAgentChatQueuedSteerActions({
    activeConversationKey: "workspace:conversation",
    getConversationChatState: () => ({ queuedPrompts: [queued, held("p2", "another queued row")] }),
    chat: { selectedChatModelId: "codex:test" },
    readWorkingRunId: () => runId,
    queueAuthority: {
      async steerQueuedPromptByPromptId(promptId, targetRunId) {
        calls.push(["steer", promptId, targetRunId])
        return result(promptId === "p1" ? "delivered" : "uncertain")
      },
      async resendQueuedSteerByPromptId(promptId) {
        calls.push(["resend", promptId])
        return result("delivered", "confirmed by retry")
      },
      async discardQueuedSteerByPromptId(promptId) {
        calls.push(["discard", promptId])
        return result("discarded")
      },
    },
    dispatchChatActionForConversation: (conversationKey, action) => actions.push({ conversationKey, action }),
    setStudioFeedbackToast: ({ kind, presentation }) => notices.push({ kind, presentation }),
  })

  assert.equal(await handlers.handleSteerQueuedPrompt("missing"), null)
  assert.equal(await handlers.handleSteerQueuedPrompt("p1"), null)
  assert.deepEqual(calls, [])
  runId = "live-run"
  assert.equal(await handlers.handleSteerQueuedPrompt("p1"), "delivered")
  assert.equal(await handlers.handleSteerQueuedPrompt("p2"), "uncertain")
  assert.equal(actions.length, 1, "uncertain delivery stays out of the transcript")
  await handlers.handleDecideQueuedSteer("resend", "p2")
  await handlers.handleDecideQueuedSteer("discard", "p2")
  assert.deepEqual(calls, [["steer", "p1", "live-run"], ["steer", "p2", "live-run"], ["resend", "p2"], ["discard", "p2"]])
  assert.deepEqual(actions.map(({ conversationKey, action }) => {
    assert.ok(action.type === "chat/addLocalEntries")
    return { conversationKey, entries: action.entries.map(({ id, body, modelId, createdAt }) => ({ id, body, modelId, createdAt })) }
  }), [
    { conversationKey: "workspace:conversation", entries: [{ id: "desktop-run-steer:live-run:p1", body: queued.body, modelId: "claude-sonnet", createdAt }] },
    { conversationKey: "workspace:conversation", entries: [{ id: "desktop-run-steer:resend:p2", body: "confirmed by retry", modelId: "claude-sonnet", createdAt }] },
  ])
  assert.deepEqual(notices.map(({ kind, presentation }) => [kind, presentation]), [
    ["error", undefined], ["success", "announcement"], ["error", undefined], ["success", "announcement"], ["success", "announcement"],
  ])
})
