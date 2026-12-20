import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import { createStudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import { createInitialStudioState } from "../app/studio/_state/studioReducer.ts"
import type { StudioAction } from "../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"

registerRepositoryImportResolution()
const client = await import("../lib/agent/codevalancheAgentStudioClient.ts")
const entered = { current: Promise.withResolvers<void>() }
const reply = { current: Promise.withResolvers<CodevalancheAgentStudioProjection>() }
mock.module("../lib/agent/codevalancheAgentStudioClient.ts", { namedExports: {
  ...client,
  restoreCodevalancheAgentStudioRun: async (options: Parameters<typeof client.restoreCodevalancheAgentStudioRun>[0]) => {
    entered.current.resolve()
    const projection = await reply.current.promise
    options.onEvents?.([{ v: 1, runId: "run_late", seq: 1, ts: "2026-10-25T00:00:00Z",
      kind: "tool.stdout", payloadV: 1, payload: { capabilityId: "external_agent.run", chunk: "late answer" } }])
    return { ok: true, projection }
  },
} })
const { runAgentChatDesktopProtocolLifecycle } = await import("../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts")

for (const status of ["running", "finished"] as const) {
  test(`cancellation during restore cannot publish late ${status} events or projection through the real lifecycle`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    entered.current = Promise.withResolvers<void>()
    reply.current = Promise.withResolvers<CodevalancheAgentStudioProjection>()
    const registry = createStudioActiveRunRegistry()
    const context = { workspaceId: "workspace", conversationId: "conversation", conversationKey: "workspace:conversation", selectedPath: null, projectContext: null }
    const following = Promise.withResolvers<void>()
    const actions: StudioAction[] = []
    const projections: Array<CodevalancheAgentStudioProjection | null> = []
    const outcomes: boolean[] = []
    let events = 0, persisted = 0
    const projection = (nextStatus: "running" | "finished") => ({ runId: "run_late", status: nextStatus,
      summary: nextStatus, assistantMessage: nextStatus === "finished" ? "Late answer" : null,
    }) as CodevalancheAgentStudioProjection
    const chat = createInitialStudioState({ previewSession: null }).chat
    const input: Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0] = {
      draft: { id: "draft", conversationId: context.conversationId, body: "Start", createdAt: "2026-10-25T00:00:00Z",
        attachments: [], modelId: "codex:fixture", mode: "write", reasoningEffort: null },
      runContext: context, workspaceRoot: "fixture-workspace", workspaceName: "Fixture", activeGoal: null,
      authoritySignal: new AbortController().signal, isModelAuthorityCurrent: () => true,
      activeRunKind: "exclusive", activeStudioRunRegistry: registry,
      getConversationChatState: () => chat,
      dispatchChatActionForConversation: (_key: string, action: StudioAction) => actions.push(action),
      clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
      setError() {}, setStudioFeedbackToast() {}, refreshDesktopAgentRunHistory() {},
      setDesktopAgentProjection: (value: CodevalancheAgentStudioProjection | null) => {
        projections.push(value)
        if (value?.status === "running") following.resolve()
      },
      abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {}, isAgentRunContextCurrent: () => true,
      isAbortError: () => false, handleStreamEvent: () => { events++; return null },
      checkpointLocalChatEntries() {}, clearCheckpointLocalChatEntries() {}, removeTransientLocalChatEntries() {},
      restoreSubmittedDraftToComposer() {}, persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => { persisted++; return true },
      routerRefresh() {}, notifyRunCompleted: async () => {}, notifyRunFailed: async () => {},
      readCodevalancheDesktopRateLimitNotice: async () => null, isCodexOrClaudeModel: () => true, writeDesktopAgentRunId() {},
      reportRunOutcome: (_context: unknown, completed: boolean) => { outcomes.push(completed) },
      startExternalRun: async (options: { onRunStarted?: (runId: string) => void | Promise<void> }) => {
        await options.onRunStarted?.("run_late")
        return { ok: true, runId: "run_late", projection: projection("running") }
      },
    }
    const execution = runAgentChatDesktopProtocolLifecycle(input)
    await following.promise
    t.mock.timers.tick(5_000)
    await entered.current.promise
    const before = { actions: actions.length, projections: projections.length }
    assert.equal(registry.abort(context.conversationKey, "user_cancelled"), true)
    reply.current.resolve(projection(status))
    await execution
    assert.equal(events, 0, "late durable events never reach the stream reducer")
    assert.equal(actions.length, before.actions, "no late transcript or progress changes")
    assert.equal(projections.length, before.projections, "no late projection reaches the chat")
    assert.equal(persisted, 0, "the late answer cannot be persisted as an adopted turn")
    assert.deepEqual(outcomes, [], "cancellation cannot be replaced by a late successful outcome")
  })
}
