import assert from "node:assert/strict"
import test from "node:test"

import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { projectCodevalancheStudioConversationTurns } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import { studioReducer } from "../app/studio/_state/studioReducer.ts"
import type { StudioAction, StudioChatLocalEntry, StudioChatState, StudioState } from "../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheHarnessSteerDeliveredEnvelope } from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"

/**
 * Item 2, review 1 + 2 (8 Oct 2026): the split must outlive the run's end.
 *
 *  1. Stop and failure REBUILD the turn under a new id
 *     (`desktop-stopped-assistant-<run>`, `desktop-failed-assistant-<run>`)
 *     from the words it showed. The rebuilt entry had no cut, so the owner's
 *     original order came back the moment the run ended: [prompt, steer,
 *     "Part A\n\nPart B\n\nThe run was stopped."].
 *  2. A finished run's answer is only its LAST item (Codex keeps the last
 *     `agentMessage`; Claude its result), so the cut never matched it and was
 *     dropped. The earlier pieces are words the person already saw stream;
 *     they stay, the last piece becomes the final answer.
 *
 * Driven through the REAL lifecycle, stream handler, reducer and projection.
 */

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

async function runSteeredTurn(end: End) {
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
    checkpointLocalChatEntries: () => undefined, clearCheckpointLocalChatEntries: () => undefined,
    routerRefresh: () => undefined, notifyRunCompleted: async () => undefined, notifyRunFailed: async () => undefined,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: () => undefined, refreshDesktopAgentRunHistory: () => undefined, setDesktopAgentProjection: () => undefined,
    writeDesktopAgentRunId: () => undefined, isCodexOrClaudeModel: () => true,
    handleStreamEvent: (conversationKey: string, assistantEntryId: string, event: CodevalancheAgentEvent) =>
      applyAgentChatDesktopProtocolStreamEvent({ conversationKey, assistantEntryId, event, telemetry, getConversationChatState: chat, dispatchChatActionForConversation: dispatch }),
    startExternalRun: async (options: { onEvent: (event: CodevalancheAgentEvent) => void; onRunStarted?: (runId: string) => Promise<void> }) => {
      await options.onRunStarted?.(RUN)
      let seq = 0
      options.onEvent(stdout(++seq, delta("Part A", "msg_1")))
      options.onEvent(stdout(++seq, `${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: RUN, messageId: "steer_a1", turnId: "turn_1" })}\n`))
      // The steer route answers; its message is in the transcript.
      dispatch(KEY, { type: "chat/addLocalEntries", entries: [steerEntry] })
      options.onEvent(stdout(++seq, echo("steer_a1")))
      options.onEvent(stdout(++seq, delta("Part B", "msg_2")))
      return { ok: end.ok, runId: RUN, projection: projection(end) }
    },
  } as unknown as Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0]
  await runAgentChatDesktopProtocolLifecycle(input)
  return projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: chat().localEntries })
}

test("review 1: a stopped run keeps its answer split around the steer", async () => {
  const turns = await runSteeredTurn({ status: "cancelled", ok: false })
  assert.deepEqual(turns.map((turn) => turn.body), ["Go.", "Part A", "the browser stopped", "Part B\n\nThe run was stopped."])
  assert.equal(turns[3]!.id, `desktop-stopped-assistant-${RUN}`)
})

test("review 1: a failed run keeps its answer split around the steer", async () => {
  const turns = await runSteeredTurn({ status: "failed", ok: false })
  assert.deepEqual(turns.map((turn) => turn.body), ["Go.", "Part A", "the browser stopped", "Part B"])
  assert.equal(turns[3]!.id, `desktop-failed-assistant-${RUN}`)
})

test("review 2: a finished run whose answer is its last item keeps the earlier pieces it streamed", async () => {
  const turns = await runSteeredTurn({ status: "finished", ok: true, assistantMessage: "Part B" })
  assert.deepEqual(turns.map((turn) => turn.body), ["Go.", "Part A", "the browser stopped", "Part B"])
  assert.equal(turns[3]!.id, "desktop-assistant-draft_1", "the last piece is the finished answer, with its footer")
  assert.equal(turns[3]!.steerSegment?.runLive, false)
})

test("review 2: the server's copy of that answer keeps the same pieces", () => {
  const local: StudioChatLocalEntry = {
    id: "desktop-assistant-draft_1", role: "assistant", title: "codex", body: "Part B", createdAt: "2026-10-08T09:00:00.000Z",
    modelId: "codex:gpt-6-luna", runId: RUN, status: "done",
    steerSegments: [{ steerMessageId: STEER_ID, at: 8 }], steerSegmentLead: "Part A\n\n",
  }
  const server = (body: string) => [
    { id: `message:desktop-run-user:${RUN}`, kind: "user" as const, title: "Prompt", body: "Go.", createdAt: "2026-10-08T08:59:00.000Z", relatedId: RUN, status: "neutral" as const },
    { id: `message:${STEER_ID}`, kind: "user" as const, title: "Prompt", body: "the browser stopped", createdAt: "2026-10-08T09:01:00.000Z", relatedId: null, status: "neutral" as const },
    { id: `message:desktop-run-assistant:${RUN}`, kind: "agent" as const, title: "codex", body, createdAt: "2026-10-08T09:02:00.000Z", relatedId: RUN, status: "success" as const },
  ]
  const kept = projectCodevalancheStudioConversationTurns({ serverEntries: server("Part B\n\n## Changed files\n- `a.ts`"), localEntries: [local] })
  assert.deepEqual(kept.map((turn) => turn.body), ["Go.", "Part A", "the browser stopped", "Part B\n\n## Changed files\n- `a.ts`"])
  assert.equal(kept[3]!.steerSegment?.answerBody, "Part A\n\nPart B\n\n## Changed files\n- `a.ts`", "the footer copies the whole answer")
  // A server answer that is not that final answer is shown whole, as Q67 places it.
  const other = projectCodevalancheStudioConversationTurns({ serverEntries: server("A different answer."), localEntries: [local] })
  assert.deepEqual(other.map((turn) => turn.body), ["Go.", "the browser stopped", "A different answer."])
})
