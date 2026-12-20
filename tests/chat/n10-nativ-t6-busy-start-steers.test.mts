// n10-NATIV T6 (Maintainer, 15 Nov 2026: Steer must work like Claude Code / Codex CLI).
// The start route answers 409 when another run already holds the conversation (another
// window, the queue, a restart). Its answer now names that run (`holdingRunId`).
// With Steer, the refused message goes INTO that run, in the same turn -- as a message
// typed while the agent works. With Queue it waits for the next turn, as before.
// Never: the refused message's turn shown as failed, or the other run taken for this one.
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { isAbortError } from "../../lib/ai/abort.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry } from "../../app/studio/_components/containers/useStudioRunController.ts"
import {
  buildAgentChatRefusedStartSend, queueAgentChatRefusedStart,
  registerAgentChatLostFollowUpDoor, releaseAgentChatLostFollowUpDoor, type AgentChatLostFollowUpSend,
} from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
import { createInitialStudioState, studioReducer, type StudioAction, type StudioState } from "../../app/studio/_state/studioReducer.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

registerRepositoryImportResolution()

const BUSY = { requestId: "start", ok: false, error: "codevalanche_desktop_conversation_queue_claim_active",
  reason: "conversation_run_already_running" }

async function refusedTurn(t: { after: (fn: () => void) => void }, answer: Record<string, unknown>) {
  const previousFetch = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url instanceof Request ? url.url : url)
    requests.push(`${init?.method ?? "GET"} ${path}`)
    if (path === "/api/codevalanche-desktop/agent/runs") return new Response(JSON.stringify(answer), { status: 409, headers: { "content-type": "application/json" } })
    throw new Error(`unexpected request: ${path}`)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = previousFetch })
  const conversationKey = "workspace_1:cwc_t6"
  const handed: AgentChatLostFollowUpSend[] = []
  registerAgentChatLostFollowUpDoor(conversationKey, (send) => { handed.push(send) })
  t.after(() => releaseAgentChatLostFollowUpDoor(conversationKey))
  const runContext = { workspaceId: "workspace_1", conversationId: "cwc_t6", conversationKey, selectedPath: null, projectContext: null }
  const draft = {
    id: "draft-t6", conversationId: runContext.conversationId, body: "also run the linter", createdAt: "2026-11-15T09:00:00.000Z",
    attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "claude:sonnet",
    modelChoice: { driverId: "claude", connectionId: "connection-1", modelId: "sonnet", harnessId: "claude" },
    reasoningEffort: "medium", mode: "chat",
  }
  let state: StudioState = createInitialStudioState({ previewSession: null })
  const dispatch = (_key: string, action: StudioAction) => { state = studioReducer(state, action) }
  const seen = { errors: [] as string[], failedNotices: 0, recordedRuns: [] as string[], restored: 0 }
  await runAgentChatDesktopProtocolLifecycle({
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext, workspaceRoot: "C:/repo", workspaceName: "T6", activeRunKind: "native_full",
    activeStudioRunRegistry: createStudioActiveRunRegistry(),
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
    setError: (message: unknown) => { if (message) seen.errors.push(String(message)) },
    setStudioFeedbackToast() {},
    setDesktopAgentProjection() {},
    onProjectionRestored() {}, refreshDesktopAgentRunHistory() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: () => null,
    checkpointLocalChatEntries() {}, clearCheckpointLocalChatEntries() {},
    removeTransientLocalChatEntries: (key: string, entryIds: string[]) => dispatch(key, { type: "chat/removeLocalEntries", entryIds }),
    restoreSubmittedDraftToComposer: () => { seen.restored += 1 },
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {},
    notifyRunCompleted: async () => {}, notifyRunFailed: async () => { seen.failedNotices += 1 },
    writeDesktopAgentRunId: (_w: string, _c: string, _r: string, runId: string) => { seen.recordedRuns.push(runId) },
    onServerRunStarted: ({ runId }: { runId: string }) => { seen.recordedRuns.push(runId) },
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async () => {},
    startExternalRun: (options: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) => startCodevalancheAgentStudioExternalRun(options),
  } as never)
  return { handed, seen, requests, localEntries: () => state.chat.localEntries }
}

test("T6: a start refused because the conversation is busy hands the message on, never shows it as failed", async (t) => {
  const turn = await refusedTurn(t, BUSY)
  assert.deepEqual(turn.seen.errors, [], "no error line")
  assert.equal(turn.seen.failedNotices, 0, "no 'run failed' notification")
  assert.equal(turn.seen.restored, 0, "the words are not put back in the box")
  assert.deepEqual(turn.handed.map((send) => send.sentMessage), ["also run the linter"])
})

test("T6: the busy answer's run is carried with the message and never taken for this start's own run", async (t) => {
  const turn = await refusedTurn(t, { ...BUSY, holdingRunId: "run_busy" })
  assert.deepEqual(turn.handed.map((send) => send.holdingRunId), ["run_busy"])
  assert.deepEqual(turn.seen.recordedRuns, [], "this window does not adopt the other run as the one it started")
  assert.deepEqual(turn.seen.errors, [])
})

type QueueCall = { message: string; startupSteer?: { runId: string; messageId: string; origin: string } }
function door(t: TestContext, behavior: "steer" | "queue") {
  const calls: QueueCall[] = []
  const fixture = createAgentChatSubmitFixture({ followUp: {
    agentChatRunActivity: { isRunning: true },
    readFollowUpBehavior: () => behavior,
    handleQueueAgentPrompt: (async (_fast: unknown, message: string, _at: unknown, observe?: { startupSteer?: QueueCall["startupSteer"] }) => {
      calls.push({ message, ...(observe?.startupSteer ? { startupSteer: observe.startupSteer } : {}) })
      return true
    }) as never,
  } })
  const key = fixture.followUpPorts.activeConversationKey
  async function finishHandOver() {
    const chain = fixture.followUpPorts.queueHandOverChainRef.current
    const pending = chain.get(key)
    assert.ok(pending, "the refused message entered the handover chain")
    await pending
    // Keep the original duplicate-delivery observation window on the test clock.
    t.mock.timers.tick(20)
    await chain.get(key)
  }
  return { calls, key, finishHandOver, release: () => releaseAgentChatLostFollowUpDoor(key) }
}
const refused = (overrides: Partial<Parameters<typeof buildAgentChatRefusedStartSend>[0]> = {}) => ({
  body: "also run the linter", createdAt: "2026-11-15T09:00:00.000Z", executionContext: undefined, nativePermission: undefined, attachments: [], ...overrides,
})

test("T6 Steer: a busy start's message goes into the run that holds the conversation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const d = door(t, "steer"); t.after(d.release)
  assert.equal(queueAgentChatRefusedStart(d.key, buildAgentChatRefusedStartSend(refused(), "run_busy")), true)
  await d.finishHandOver()
  assert.equal(d.calls.length, 1)
  assert.equal(d.calls[0]!.startupSteer?.runId, "run_busy", "handed to THAT run, in its turn")
  assert.equal(d.calls[0]!.startupSteer?.origin, "new")
  assert.ok(d.calls[0]!.startupSteer?.messageId)
})

test("T6 Queue: the same message waits for the next turn, as before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const d = door(t, "queue"); t.after(d.release)
  queueAgentChatRefusedStart(d.key, buildAgentChatRefusedStartSend(refused(), "run_busy"))
  await d.finishHandOver()
  assert.deepEqual(d.calls, [{ message: "also run the linter" }])
})

test("T6 Steer: with files, a session command, or no run named, the message waits for the next turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const file = { localId: "l1", id: "att_1", batchId: "b", fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1, kind: "document", previewUrl: null, status: "ready", error: null } as never
  for (const send of [
    buildAgentChatRefusedStartSend(refused({ attachments: [file] }), "run_busy"),
    buildAgentChatRefusedStartSend(refused({ body: "/compact" }), "run_busy"),
    buildAgentChatRefusedStartSend(refused(), null),
  ]) {
    const d = door(t, "steer")
    try {
      queueAgentChatRefusedStart(d.key, send)
      await d.finishHandOver()
      assert.equal(d.calls.length, 1)
      assert.equal(d.calls[0]!.startupSteer, undefined, `queued without a steer: ${send.sentMessage}`)
    } finally { d.release() }
  }
})
