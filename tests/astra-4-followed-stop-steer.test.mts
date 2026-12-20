import assert from "node:assert/strict"
import test, { mock, type TestContext } from "node:test"

import { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { projectCodevalancheStudioConversationTurns } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import { studioReducer } from "../app/studio/_state/studioReducer.ts"
import type { StudioAction, StudioChatLocalEntry, StudioChatState, StudioState } from "../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheHarnessSteerDeliveredEnvelope } from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"

// Only the remote read is controlled. Run ownership, stream reduction, adoption,
// rebuilding the stopped/failed turn, and rendering its steer order stay real.
const client = await import("../lib/agent/codevalancheAgentStudioClient.ts")
let followedEnd: End
mock.module("../lib/agent/codevalancheAgentStudioClient.ts", { namedExports: {
  ...client,
  restoreCodevalancheAgentStudioRun: async () => ({ ok: true, projection: projection(followedEnd) }),
} })
const { runAgentChatDesktopProtocolLifecycle } = await import("../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts")

const RUN = "run_42_e5f6"
const KEY = "workspace_1:conversation_1"
const STEER_ID = `desktop-run-steer:${RUN}:steer_a1`

type End = { status: CodevalancheAgentStudioProjection["status"]; ok: boolean; assistantMessage?: string | null }

function projection(end: End): CodevalancheAgentStudioProjection {
  return {
    runId: RUN, status: end.status, summary: end.status, assistantMessage: end.assistantMessage ?? null,
    pendingRemoteApproval: null, pendingApproval: null, externalDiff: null, externalDiffDecision: null, changeSet: null,
    externalDiffVerified: false, proofCard: { runId: RUN, status: "unverified", claims: [] }, timeline: [],
    messageParts: [], childActivities: [],
  } as unknown as CodevalancheAgentStudioProjection
}

function stdout(seq: number, chunk: string): CodevalancheAgentEvent {
  return { v: 1, runId: RUN, seq, ts: "2026-10-08T09:00:00.000Z", kind: "tool.stdout", payloadV: 1, payload: { capabilityId: "external_agent.run", chunk } } as CodevalancheAgentEvent
}
const delta = (text: string, itemId: string) => JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId, text, done: false })
const echo = (clientId: string) => JSON.stringify({
  schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: "item/completed",
  raw: { type: "item/completed", item: { type: "userMessage", id: "item_user_2", clientId, content: [{ type: "text", text: "the browser stopped" }] } },
})

async function runSteeredTurn(end: End, context: TestContext, projectionOnlyAnswer?: string) {
  followedEnd = end
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const following = Promise.withResolvers<void>()
  const persisted: StudioChatLocalEntry[] = []
  let state = { chat: { localEntries: [] as StudioChatLocalEntry[], runningElapsedMs: 0, runningStatusLabel: "" } } as unknown as StudioState
  const chat = () => state.chat as StudioChatState
  const ENTRY_ACTIONS = new Set(["chat/addLocalEntries", "chat/appendLocalEntryBody", "chat/replaceLocalEntryBody", "chat/markLocalEntrySteerSegments", "chat/removeLocalEntries"])
  const dispatch = (_key: string, action: StudioAction) => {
    if (ENTRY_ACTIONS.has(action.type)) state = studioReducer(state, action)
  }
  const telemetry = createAgentChatHarnessTelemetry()
  const steerEntry: StudioChatLocalEntry = {
    id: STEER_ID, role: "user", title: "You", body: "the browser stopped",
    createdAt: new Date(Date.now() + 60_000).toISOString(), modelId: "codex:gpt-6-luna",
  }
  const input = {
    draft: {
      id: "draft_1", conversationId: "conversation_1", body: "Go.", createdAt: "2026-10-08T08:59:00.000Z",
      workspaceRevision: "rev-1", attachments: [], modelId: "codex:gpt-6-luna", reasoningEffort: null, mode: "chat",
    },
    runContext: { workspaceId: "workspace_1", conversationId: "conversation_1", conversationKey: KEY, projectContext: null },
    conversationEntries: [], activeGoal: null, authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true, workspaceRoot: "C:/projects/demo", workspaceName: "demo",
    activeRunKind: "desktop-agent",
    activeStudioRunRegistry: { hasBlocking: () => false, register: () => true, release: () => undefined, unregister: () => undefined, setServerRunId: () => undefined },
    activeConversationKeyRef: { current: KEY },
    getConversationChatState: chat,
    dispatchChatActionForConversation: dispatch,
    patchActiveComposerDraft: () => undefined, patchStoredComposerDraft: () => undefined, clearSubmittedComposerDraft: () => undefined,
    setError: () => undefined, setStudioFeedbackToast: () => undefined,
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale: () => undefined,
    isAgentRunContextCurrent: () => true, isAbortError: () => false,
    removeTransientLocalChatEntries: (key: string, entryIds: string[]) => dispatch(key, { type: "chat/removeLocalEntries", entryIds }),
    clearSubmittedLocalChatAttachments: () => undefined, restoreSubmittedDraftToComposer: () => undefined,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    checkpointLocalChatEntries: (entries: StudioChatLocalEntry[], options?: { persist?: true }) => { if (options?.persist) persisted.push(...entries) }, clearCheckpointLocalChatEntries: () => undefined,
    routerRefresh: () => undefined, notifyRunCompleted: async () => undefined, notifyRunFailed: async () => undefined,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: () => undefined, refreshDesktopAgentRunHistory: () => undefined, setDesktopAgentProjection: (value: CodevalancheAgentStudioProjection | null) => { if (value?.status === "running") following.resolve() },
    writeDesktopAgentRunId: () => undefined, isCodexOrClaudeModel: () => true,
    handleStreamEvent: (conversationKey: string, assistantEntryId: string, event: CodevalancheAgentEvent) =>
      applyAgentChatDesktopProtocolStreamEvent({ conversationKey, assistantEntryId, event, telemetry, getConversationChatState: chat, dispatchChatActionForConversation: dispatch }),
    startExternalRun: async (options: { onEvent: (event: CodevalancheAgentEvent) => void; onRunStarted?: (runId: string) => Promise<void> }) => {
      await options.onRunStarted?.(RUN)
      if (projectionOnlyAnswer) return { ok: true, runId: RUN,
        projection: projection({ status: "running", ok: true, assistantMessage: projectionOnlyAnswer }) }
      let seq = 0
      options.onEvent(stdout(++seq, delta("Part A", "msg_1")))
      options.onEvent(stdout(++seq, `${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: RUN, messageId: "steer_a1", turnId: "turn_1" })}\n`))
      // The steer route answers; its message is in the transcript.
      dispatch(KEY, { type: "chat/addLocalEntries", entries: [steerEntry] })
      options.onEvent(stdout(++seq, echo("steer_a1")))
      options.onEvent(stdout(++seq, delta("Part B", "msg_2")))
      return { ok: true, runId: RUN, projection: projection({ status: "running", ok: true }) }
    },
  } as unknown as Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0]
  const execution = runAgentChatDesktopProtocolLifecycle(input)
  await following.promise
  const beforeEnd = projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: chat().localEntries })
  context.mock.timers.tick(5_000)
  await execution
  return { turns: projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: chat().localEntries }), persisted, beforeEnd }
}

for (const status of ["cancelled", "failed"] as const) {
  test(`a followed ${status} run retains the answer already shown from a projection without deltas`, async context => {
    const result = await runSteeredTurn({ status, ok: false, assistantMessage: "Already visible answer" }, context, "Already visible answer")
    assert.deepEqual(result.beforeEnd.map(turn => turn.body), ["Go.", "Already visible answer"])
    assert.deepEqual(result.turns.map(turn => turn.body), ["Go.", status === "cancelled"
      ? "Already visible answer\n\nThe run was stopped." : "Already visible answer"])
  })
}

for (const status of ["cancelled", "failed"] as const) {
  test(`a ${status} run followed after stream EOF preserves and persists its answer around the steer`, async context => {
    const result = await runSteeredTurn({ status, ok: false, assistantMessage: "Part A\n\nPart B" }, context)
    const last = status === "cancelled" ? "Part B\n\nThe run was stopped." : "Part B"
    assert.deepEqual(result.turns.map(turn => turn.body), ["Go.", "Part A", "the browser stopped", last])
    assert.equal(result.persisted.length, 1, "the saved cut must survive reload of the conversation")
    assert.deepEqual(result.persisted[0]!.steerSegments, [{ steerMessageId: STEER_ID, at: 8 }])
  })
}
