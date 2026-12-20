// Sol 24 Nov 2026 (P14-P16, measured on Maintainer's profile): a message sent while the Coordinator
// ran a turn of its own was refused at start (`queue_claim_active`), handed to the queue, and then
// paused by the end of the turn that never started -- it stood grey, "Paused", for good. After a
// restart the same words came back as an unsent draft in the box as well.
// Now: the refused start reports itself as handed to the queue (no pause), and the stored
// composer draft is cleared, because the words wait in the durable queue.
import assert from "node:assert/strict"
import test from "node:test"

import { isAbortError } from "../../lib/ai/abort.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry } from "../../app/studio/_components/containers/useStudioRunController.ts"
import {
  registerAgentChatLostFollowUpDoor, releaseAgentChatLostFollowUpDoor, type AgentChatLostFollowUpSend,
} from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
import { createInitialStudioState, studioReducer, type StudioAction, type StudioState } from "../../app/studio/_state/studioReducer.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

async function turn(t: { after: (fn: () => void) => void }, answer: Record<string, unknown>, status: number) {
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = String(url instanceof Request ? url.url : url)
    if (path === "/api/codevalanche-desktop/agent/runs") return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } })
    throw new Error(`unexpected request: ${path}`)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = previousFetch })
  const conversationKey = "workspace_1:cwc_sol24n"
  const handed: AgentChatLostFollowUpSend[] = []
  registerAgentChatLostFollowUpDoor(conversationKey, (send) => { handed.push(send) })
  t.after(() => releaseAgentChatLostFollowUpDoor(conversationKey))
  const runContext = { workspaceId: "workspace_1", conversationId: "cwc_sol24n", conversationKey, selectedPath: null, projectContext: null }
  const draft = {
    id: "draft-sol24n", conversationId: runContext.conversationId, body: "[P14] Pregateste integrarea", createdAt: "2026-11-24T07:55:44.000Z",
    attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "claude:opus",
    modelChoice: { driverId: "claude", connectionId: "connection-1", modelId: "opus", harnessId: "claude" },
    reasoningEffort: "high", mode: "chat",
  }
  let state: StudioState = createInitialStudioState({ previewSession: null })
  const dispatch = (_key: string, action: StudioAction) => { state = studioReducer(state, action) }
  const seen = { cleared: [] as (string | undefined)[], restored: 0, outcomes: [] as unknown[], projections: [] as ({ status?: string } | null)[] }
  await runAgentChatDesktopProtocolLifecycle({
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext, workspaceRoot: "C:/repo", workspaceName: "Sol", activeRunKind: "native_full",
    activeStudioRunRegistry: createStudioActiveRunRegistry(),
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft: (_d: unknown, _c: unknown, phase?: string) => { seen.cleared.push(phase) },
    clearSubmittedLocalChatAttachments() {},
    setError() {}, setStudioFeedbackToast() {}, setDesktopAgentProjection: (projection: { status?: string } | null) => { seen.projections.push(projection) },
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
    notifyRunCompleted: async () => {}, notifyRunFailed: async () => {},
    writeDesktopAgentRunId() {}, onServerRunStarted() {},
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async (_c: unknown, completed: boolean, options?: unknown) => { seen.outcomes.push([completed, options ?? null]) },
    startExternalRun: (options: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) => startCodevalancheAgentStudioExternalRun(options),
  } as never)
  return { handed, seen }
}

const BUSY = { requestId: "start", ok: false, error: "codevalanche_desktop_conversation_queue_claim_active",
  reason: "conversation_run_already_running", holdingRunId: "run_missions_coordinator" }

test("a start refused because the Coordinator is busy goes to the queue, is not paused, and leaves the stored draft", async (t) => {
  const { handed, seen } = await turn(t, BUSY, 409)
  assert.equal(handed.length, 1, "the words were handed to the conversation's queue once")
  assert.equal(handed[0]!.sentMessage, "[P14] Pregateste integrarea")
  assert.deepEqual(seen.outcomes, [[false, { startHandedToQueue: true }]], "the end of the turn that never started says it was handed on: no pause")
  assert.deepEqual(seen.cleared, ["before-admission", undefined], "the stored draft is cleared: the words wait in the queue, not in the box")
  assert.equal(seen.restored, 0, "nothing is put back in the box")
})

// SOL-24n 0016 (t14-corelat round 5): the busy answer was left as the conversation's run state,
// "failed" with the raw code, and the status line read "Run failed: codevalanche_desktop_conversation_queue_claim_active"
// beside "Follow-up queued". A start handed to the queue never ran, so it leaves no run state behind.
test("a start handed to the queue leaves no failed run state, so no raw code is read out", async (t) => {
  const { seen } = await turn(t, BUSY, 409)
  assert.equal(seen.projections.at(-1), null, "the last run state is cleared: nothing says the run failed")
  assert.ok(!seen.projections.some((p, i) => p?.status === "failed" && i === seen.projections.length - 1))
})

test("a start refused for another reason is still a failed send: it reports a plain failure", async (t) => {
  const { handed, seen } = await turn(t, { requestId: "start", ok: false, error: "claude_model_id_invalid" }, 422)
  assert.equal(handed.length, 0)
  assert.deepEqual(seen.outcomes, [[false, null]], "a refused start that queued nothing reports a plain failure, as before")
})
