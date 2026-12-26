// A start refused as busy after Stop was pressed goes back to the box; without a Stop it is queued.
import assert from "node:assert/strict"
import test from "node:test"

import { noteAgentChatPersonStop } from "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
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

const BUSY = { requestId: "start", ok: false, error: "codevalanche_desktop_conversation_queue_claim_active",
  reason: "conversation_run_already_running" }

async function refusedTurn(t: { after: (fn: () => void) => void }, answer: Record<string, unknown>, extra: Record<string, unknown> = {}) {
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
    ...extra,
  } as never)
  return { handed, seen, requests, localEntries: () => state.chat.localEntries }
}

for (const stopped of [true, false]) test(`a start refused as busy, ${stopped ? "with Stop pressed meanwhile: back in the box, not queued" : "no Stop: queued as before"}`, async t => {
  const turn = await refusedTurn(t, BUSY, { startGuards: { canStart: () => true, onDispatched() {}, hasPendingAuthorizedStop: () => stopped } })
  assert.deepEqual([turn.handed.map(send => send.sentMessage), turn.seen.restored], stopped ? [[], 1] : [["also run the linter"], 0])
})

test("a start refused as busy after Stop ended the run that held the conversation: back in the box, not queued", async t => {
  // The Stop went to the run on screen or came from another window, so this attempt holds no Stop of its own.
  const turn = await refusedTurn(t, BUSY, {
    startGuards: { canStart: () => true, onDispatched() {}, hasPendingAuthorizedStop: () => false },
    startExternalRun: (options: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) => {
      noteAgentChatPersonStop("workspace_1:cwc_t6")
      return startCodevalancheAgentStudioExternalRun(options)
    },
  })
  assert.deepEqual([turn.handed.map(send => send.sentMessage), turn.seen.restored], [[], 1])
})
