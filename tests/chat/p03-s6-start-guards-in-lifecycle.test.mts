// P03 S6 (execuția 36): the Send port `startExternalRun` is the Studio client itself; the checks
// that used to sit in a wrapper closure in agentChatDesktopProtocolDraftActions.ts come as data
// (`startGuards`) and the lifecycle runs them right before the start request leaves.
import assert from "node:assert/strict"
import test from "node:test"

import { isAbortError } from "../../lib/ai/abort.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry } from "../../app/studio/_components/containers/useStudioRunController.ts"
import { createInitialStudioState, studioReducer, type StudioAction, type StudioState } from "../../app/studio/_state/studioReducer.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

type Started = { signal: AbortSignal; hasPendingAuthorizedStop?: () => boolean }

async function send(guards: { canStart: () => boolean; pendingStop?: boolean } | null) {
  const runContext = { workspaceId: "workspace_1", conversationId: "cwc_s6", conversationKey: "workspace_1:cwc_s6", selectedPath: null, projectContext: null }
  const draft = {
    id: "draft-s6", conversationId: runContext.conversationId, body: "Hello", createdAt: "2026-12-06T08:00:00.000Z",
    attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "codex:gpt-5",
    modelChoice: { driverId: "codex", connectionId: "connection-1", modelId: "gpt-5", harnessId: "codex" },
    reasoningEffort: "high", mode: "chat",
  }
  let state: StudioState = createInitialStudioState({ previewSession: null })
  const dispatch = (_key: string, action: StudioAction) => { state = studioReducer(state, action) }
  const seen = { started: [] as Started[], dispatched: [] as AbortSignal[], errors: [] as (string | null)[] }
  await runAgentChatDesktopProtocolLifecycle({
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext, workspaceRoot: "C:/repo", workspaceName: "S6", activeRunKind: "exclusive",
    activeStudioRunRegistry: createStudioActiveRunRegistry(),
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
    setError: (message: string | null) => { seen.errors.push(message) }, setStudioFeedbackToast() {}, setDesktopAgentProjection() {},
    onProjectionRestored() {}, refreshDesktopAgentRunHistory() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: () => null,
    checkpointLocalChatEntries() {}, clearCheckpointLocalChatEntries() {},
    removeTransientLocalChatEntries: (key: string, entryIds: string[]) => dispatch(key, { type: "chat/removeLocalEntries", entryIds }),
    restoreSubmittedDraftToComposer() {},
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {},
    notifyRunCompleted: async () => {}, notifyRunFailed: async () => {},
    writeDesktopAgentRunId() {}, onServerRunStarted() {},
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async () => {},
    startExternalRun: async (input: Started) => {
      seen.started.push(input)
      return { ok: false, runId: null, projection: { runId: "", status: "idle" }, error: "test_transport_boundary" }
    },
    ...(guards ? {
      startGuards: {
        canStart: guards.canStart,
        onDispatched: (signal: AbortSignal) => { seen.dispatched.push(signal) },
        hasPendingAuthorizedStop: () => guards.pendingStop === true,
      },
    } : {}),
  } as never)
  return seen
}

test("a start whose guard says no sends nothing", async () => {
  const seen = await send({ canStart: () => false })
  assert.equal(seen.started.length, 0, "the Studio client was not called")
  assert.equal(seen.dispatched.length, 0)
})

test("a start whose guard says yes is announced, then sent with the pending-Stop question", async () => {
  const seen = await send({ canStart: () => true, pendingStop: true })
  assert.equal(seen.started.length, 1)
  assert.equal(seen.dispatched.length, 1, "the attempt keeps its Stop from the moment it leaves")
  assert.equal(seen.dispatched[0], seen.started[0]!.signal, "announced with the start request's own signal")
  assert.equal(seen.started[0]!.hasPendingAuthorizedStop?.(), true)
})

test("without guards (tests that inject the port) the start goes out unchanged", async () => {
  const seen = await send(null)
  assert.equal(seen.started.length, 1)
  assert.equal(seen.started[0]!.hasPendingAuthorizedStop, undefined)
})
