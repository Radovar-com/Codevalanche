/**
 * Lot G — G3 (TR-07, trace audit): every turn a window drives shows its live
 * state while it works, not only some first turns.
 *
 * While a window drives a run, the conversation's projection was null from the
 * start of the turn until an approval event or the end, so the plan block, the
 * subagent row and the changes card appeared only when a later turn ended.
 * Lot G — G1 (TR-01) made the start call itself
 * (`startCodevalancheAgentStudioExternalRun`) read the run once as soon as its
 * id is known and hand that projection to `onProjection`, which starts the
 * container's 5-s poll.
 *
 * TR-13 (G3): the lifecycle's own first read, added with TR-07 on top of that
 * one, was a second full read of the same run at every start; it is gone. The
 * lifecycle publishes what the start call hands it and reads nothing itself.
 *
 * The materialized conversation's route is entered after the run id is stored,
 * never before; if no run was ever admitted, it is still entered at the end,
 * where the person's words were put back.
 */
import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { AGENT_CHAT_CONTAINER_OWNERS } from "./helpers/agentChatContainerSources.mts"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry, type StudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import { formatCodevalancheAgentPlanEnvelope } from "../lib/agent/codevalancheAgentPlanEnvelope.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import {
  buildCodevalancheAgentStudioProjection,
  type CodevalancheAgentStudioProjection,
} from "../lib/agent/codevalancheAgentStudioProjection.ts"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const CONVERSATION_ID = "cwc_tr07"

function finishedProjection(runId: string): CodevalancheAgentStudioProjection {
  return buildCodevalancheAgentStudioProjection({
    state: { ...createEmptyCodevalancheAgentRunState(), runId, status: "finished" },
    events: [],
  })
}

/** What `GET /runs/:id/events` answers mid-turn: the run running, with a Codex plan published. */
function eventsAnswer(runId: string) {
  const planChunk = formatCodevalancheAgentPlanEnvelope({
    source: "codex_app_server",
    planId: `plan_${runId}`,
    steps: [
      { id: "s1", title: "Read the notes", state: "done" },
      { id: "s2", title: "Update the notes", state: "in_progress" },
    ],
    currentStepId: "s2",
    activity: { kind: "edit", target: "notes.md" },
    updatedAt: "2026-09-26T09:00:05.000Z",
  })
  return {
    requestId: "events", ok: true, runId,
    state: { ...createEmptyCodevalancheAgentRunState(), runId, status: "running" as const },
    events: [{
      v: 1, payloadV: 1, runId, seq: 7, kind: "tool.stdout", ts: "2026-09-26T09:00:05.000Z",
      payload: { toolCallId: `external_${runId}`, chunk: planChunk },
    }],
  }
}

function stubRunReads(answers: Map<string, unknown>) {
  const original = globalThis.fetch
  const reads: string[] = []
  globalThis.fetch = (async (url: string | URL) => {
    const text = String(url)
    reads.push(text)
    const match = /\/agent\/runs\/([^/]+)\/events/u.exec(text)
    const answer = match ? answers.get(decodeURIComponent(match[1]!)) : undefined
    return new Response(JSON.stringify(answer ?? { requestId: "none", ok: false, error: "run_not_found" }), {
      status: answer ? 200 : 404, headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
  return { reads, restore: () => { globalThis.fetch = original } }
}

type Recorder = {
  published: Array<CodevalancheAgentStudioProjection | null>
  calls: string[]
  errors: string[]
}

function lifecycleInput(recorder: Recorder, options: {
  runId: string | null
  draftId: string
  registry?: StudioActiveRunRegistry
  startExternalRun: (runInput: {
    onRunStarted?: (runId: string) => void | Promise<void>
    onProjection?: (projection: CodevalancheAgentStudioProjection) => void
  }) => Promise<unknown>
}) {
  return {
    draft: {
      id: options.draftId, conversationId: CONVERSATION_ID, body: "Update the notes.", createdAt: "2026-09-26T09:00:00.000Z",
      workspaceRevision: "rev-1", attachments: [], modelId: "codex:probe", reasoningEffort: null, mode: "chat" as const,
      modelChoice: { connectionId: "conn", driverId: "codex", modelId: "probe", harnessId: "codex" },
      nativePermission: { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } },
    },
    runContext: { workspaceId: "ws", conversationId: CONVERSATION_ID, conversationKey: `ws:${CONVERSATION_ID}`, projectContext: null },
    conversationEntries: [],
    activeGoal: null,
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    workspaceRoot: "C:/projects/tr07",
    workspaceName: "tr07",
    fetchRunSettings: async () => ({ profile: {}, permissions: {} }),
    composePromptWithProfile: (prompt: string) => prompt,
    buildPermissionSnapshotForRun: () => [],
    activeRunKind: "native_full",
    activeStudioRunRegistry: options.registry ?? createStudioActiveRunRegistry(),
    activeConversationKeyRef: { current: `ws:${CONVERSATION_ID}` },
    getConversationChatState: () => ({ localEntries: [], queuedPrompts: [], runningElapsedMs: 0 }),
    dispatchChatActionForConversation: () => undefined,
    patchActiveComposerDraft: () => undefined,
    patchStoredComposerDraft: () => undefined,
    clearSubmittedComposerDraft: () => undefined,
    setError: (message: string | null) => { if (message) recorder.errors.push(message) },
    setStudioFeedbackToast: () => undefined,
    abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale: () => undefined,
    isAgentRunContextCurrent: () => true,
    isAbortError: () => false,
    removeTransientLocalChatEntries: () => undefined,
    clearSubmittedLocalChatAttachments: () => undefined,
    restoreSubmittedDraftToComposer: () => { recorder.calls.push("restoreDraft") },
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    checkpointLocalChatEntries: () => undefined,
    clearCheckpointLocalChatEntries: () => undefined,
    routerRefresh: () => undefined,
    notifyRunCompleted: async () => undefined,
    notifyRunFailed: async () => undefined,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: () => undefined,
    refreshDesktopAgentRunHistory: () => undefined,
    setDesktopAgentProjection: (projection: CodevalancheAgentStudioProjection | null) => { recorder.published.push(projection) },
    writeDesktopAgentRunId: (_w: string, _c: string, _r: string, runId: string) => { recorder.calls.push(`writeRunId:${runId}`) },
    ensureConversationRoute: () => { recorder.calls.push("enterRoute") },
    canAutoApproveRemoteApproval: () => false,
    isCodexOrClaudeModel: () => true,
    buildProviderOptionsForRun: async () => ({}),
    handleStreamEvent: () => null,
    readAssistantDeltaFromEvent: () => null,
    createLocalEntryBodyFlush: () => ({ push: () => undefined, flush: () => undefined, cancel: () => undefined }),
    startExternalRun: options.startExternalRun,
  } as unknown as Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0]
}

test("two turns in one conversation: each shows its plan while it works, and the lifecycle reads nothing itself", async (t) => {
  const stub = stubRunReads(new Map())
  t.after(stub.restore)
  const registry = createStudioActiveRunRegistry()
  for (const turn of [1, 2]) {
    const runId = `run_tr07_${turn}`
    const recorder: Recorder = { published: [], calls: [], errors: [] }
    let planShownMidTurn = false
    await runAgentChatDesktopProtocolLifecycle(lifecycleInput(recorder, {
      runId,
      draftId: `draft_tr07_${turn}`,
      registry,
      startExternalRun: async (runInput) => {
        await runInput.onRunStarted?.(runId)
        // What the start call's own first read hands over (TR-01).
        const answer = eventsAnswer(runId)
        runInput.onProjection?.(buildCodevalancheAgentStudioProjection({ state: answer.state, events: answer.events as never }))
        planShownMidTurn = recorder.published.some((projection) =>
          projection?.runId === runId && projection.agentPlan?.currentStepId === "s2")
        return { ok: true, runId, finalText: "Done.", projection: finishedProjection(runId) }
      },
    }))
    assert.deepEqual(recorder.errors, [], `turn ${turn}: the fixture must not fail inside the lifecycle`)
    assert.equal(recorder.published[0], null, `turn ${turn}: the previous projection is cleared before the new one arrives`)
    assert.equal(planShownMidTurn, true, `turn ${turn}: the plan was on screen before the turn ended`)
    assert.equal(recorder.published.at(-1)?.status, "finished", `turn ${turn}: the end still has the last word`)
    assert.equal(registry.isActive(`ws:${CONVERSATION_ID}`), false, `turn ${turn}: the next turn may acquire the same conversation`)
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(
    stub.reads.filter((url) => url.includes("/agent/runs/")),
    [],
    "one read of the run per start, the start call's; the lifecycle adds none",
  )
})

test("the new conversation's route is entered after its run id is stored, or at the end when no run started", async (t) => {
  const stub = stubRunReads(new Map())
  t.after(stub.restore)
  const started: Recorder = { published: [], calls: [], errors: [] }
  await runAgentChatDesktopProtocolLifecycle(lifecycleInput(started, {
    runId: "run_tr07_route",
    draftId: "draft_tr07_route",
    startExternalRun: async (runInput) => {
      await runInput.onRunStarted?.("run_tr07_route")
      return { ok: true, runId: "run_tr07_route", finalText: "Done.", projection: finishedProjection("run_tr07_route") }
    },
  }))
  assert.deepEqual(started.errors, [], "a started run must complete without lifecycle errors")
  assert.deepEqual(started.calls.filter((call) => call !== "restoreDraft"), ["writeRunId:run_tr07_route", "enterRoute"])

  const refused: Recorder = { published: [], calls: [], errors: [] }
  await runAgentChatDesktopProtocolLifecycle(lifecycleInput(refused, {
    runId: null,
    draftId: "draft_tr07_refused",
    startExternalRun: async () => ({ ok: false, runId: null, error: "start_refused", projection: finishedProjection("") }),
  }))
  assert.deepEqual(refused.calls, ["restoreDraft", "enterRoute"], "the words were put back in that conversation's box, so the person is taken there")

  // The container no longer enters the route itself the moment the run is launched.
  const container = AGENT_CHAT_CONTAINER_OWNERS.map(file => readFileSync(path.join(REPO_ROOT, file), "utf8")).join("\n")
  assert.doesNotMatch(container, /if \(didStartRun\) \{\s*ensureMaterializedConversationRoute\(\)/u)
})
