import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry } from "../../app/studio/_components/containers/useStudioRunController.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
export async function runNativeDefaultTransportFixture(payload: unknown, queueClaim?: unknown, onStart?: () => void, ownedResult?: Record<string, unknown>) {
  const requests: { url: string; body: any }[] = [], localEntries: any[] = [], errors: unknown[] = []
  const registry = createStudioActiveRunRegistry()
  const running = { ...createEmptyCodevalancheAgentRunState(), runId: "run_default_queue", status: "running" }
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    requests.push({ url, body: JSON.parse(init?.body ?? "{}") })
    if (requests.length === 1) onStart?.()
    return { ok: true, json: async () => requests.length === 1
      ? { requestId: "start", ok: true, runId: running.runId, state: running }
      : { requestId: "input", ok: false, runId: running.runId, state: { ...running, status: "failed" }, error: "fixture_stopped_after_input_capture" } }
  }
  await runAgentChatDesktopProtocolLifecycle({
    draft: payload, queueClaim, runContext: { workspaceId: "workspace", conversationId: "conversation", conversationKey: "workspace:conversation", projectContext: null },
    workspaceRoot: "C:/fixture-workspace", workspaceName: "Fixture", activeRunKind: "native_full", activeStudioRunRegistry: registry,
    authoritySignal: new AbortController().signal, isModelAuthorityCurrent: () => true,
    getConversationChatState: () => ({ localEntries, queuedPrompts: [] }),
    dispatchChatActionForConversation: (_key: string, action: any) => { if (action.type === "chat/addLocalEntries") localEntries.push(...action.entries) },
    clearSubmittedComposerDraft() {}, setError: (value: unknown) => errors.push(value), setStudioFeedbackToast() {}, setDesktopAgentProjection() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {}, isAgentRunContextCurrent: () => true, isAbortError: () => false,
    handleStreamEvent: () => null, checkpointLocalChatEntries() {}, clearCheckpointLocalChatEntries() {}, clearSubmittedLocalChatAttachments() {},
    removeTransientLocalChatEntries() {}, restoreSubmittedDraftToComposer() {}, persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {}, notifyRunCompleted: async () => {}, notifyRunFailed: async () => {}, writeDesktopAgentRunId() {}, refreshDesktopAgentRunHistory() {},
    notifyRunNeedsInput: () => { registry.abort("workspace:conversation", new DOMException("Fixture view detached after observing the question", "AbortError")) },
    isCodexOrClaudeModel: () => true, readCodevalancheDesktopRateLimitNotice: async () => null, reportRunOutcome() {},
    startExternalRun: async (input: any) => {
      if (!ownedResult) return startCodevalancheAgentStudioExternalRun({ ...input, fetchImpl })
      await input.onRunStarted(running.runId)
      return { runId: running.runId, ...ownedResult }
    },
  } as never)
  return { requests, localEntries, errors }
}
