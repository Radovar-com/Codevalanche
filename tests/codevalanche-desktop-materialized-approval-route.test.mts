import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import { createEmptyCodevalancheChatKernelState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { engineRunState } from "./_helpers/engineRunStates.mts"
import { buildCodevalancheAgentStudioProjection, type CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"

test("materialized conversation route mounts only after the durable desktop run id is stored", async () => {
  const order: string[] = []
  const errors: string[] = []
  const registry = createStudioActiveRunRegistry()
  const runId = "run_materialized"
  const conversationKey = "workspace_1:conversation_materialized"
  const events: CodevalancheAgentEvent[] = [
    {
      v: 1, payloadV: 1, runId, seq: 1, ts: "2026-08-23T15:00:01.000Z", kind: "run.started",
      payload: { actor: { id: "local-user", kind: "local_user" }, permissionSnapshot: [],
        workspace: { id: "workspace_1", rootRef: "local:/tmp/codevalanche-materialized-test" } },
    },
    {
      v: 1, payloadV: 1, runId, seq: 2, ts: "2026-08-23T15:00:02.000Z", kind: "approval.requested",
      payload: { approvalId: "native_codex_materialized", scope: "terminal.exec", grant: "ask", boundary: "provider",
        nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval",
          commandPreview: "Get-Content index.html", cwd: "/tmp/codevalanche-materialized-test" } },
    },
  ]
  const approval = buildCodevalancheAgentStudioProjection({ state: engineRunState(events), events })
  assert.equal(approval.pendingApproval?.approvalId, "native_codex_materialized")
  const callbacks: { onProjection?: (projection: CodevalancheAgentStudioProjection) => void } = {}
  let persistedRunId: string | null = null
  const input = {
    draft: {
      id: "draft_materialized",
      conversationId: "conversation_materialized",
      body: "Create index.html",
      createdAt: "2026-08-23T15:00:00.000Z",
      workspaceRevision: "rev-1",
      attachments: [],
      modelId: "codex:gpt-5.5",
      modelChoice: { connectionId: "conn", driverId: "codex", modelId: "gpt-5.5", harnessId: "codex" },
      nativePermission: {
        contractId: "codex",
        value: ":read-only",
        native: { permissions: ":read-only" },
      },
      reasoningEffort: "medium",
      mode: "write",
    },
    runContext: {
      workspaceId: "workspace_1",
      conversationId: "conversation_materialized",
      conversationKey,
      projectContext: null,
    },
    activeGoal: null,
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    workspaceRoot: "/tmp/codevalanche-materialized-test",
    workspaceName: "demo",
    activeRunKind: "native_full",
    activeStudioRunRegistry: registry,
    getConversationChatState: () => ({ localEntries: [], queuedPrompts: [] }),
    dispatchChatActionForConversation: () => undefined,
    clearSubmittedComposerDraft: () => undefined,
    setError: (message: string | null) => { if (message) errors.push(message) },
    setStudioFeedbackToast: () => undefined,
    abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale: () => undefined,
    isAgentRunContextCurrent: () => true,
    isAbortError: () => false,
    removeTransientLocalChatEntries: () => undefined,
    clearSubmittedLocalChatAttachments: () => undefined,
    restoreSubmittedDraftToComposer: () => undefined,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    checkpointLocalChatEntries: () => undefined,
    clearCheckpointLocalChatEntries: () => undefined,
    routerRefresh: () => undefined,
    notifyRunCompleted: async () => undefined,
    notifyRunFailed: async () => { errors.push("run-failed") },
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: () => undefined,
    refreshDesktopAgentRunHistory: () => undefined,
    ensureConversationRoute: () => {
      assert.equal(persistedRunId, runId, "navigation must find the durable run binding already stored")
      order.push("route")
    },
    writeDesktopAgentRunId: (_workspaceId: string, _conversationId: string, _root: string, id: string) => {
      assert.equal(registry.getServerRunId(conversationKey), id)
      persistedRunId = id
      order.push("persist-run-id")
    },
    // The run-start reset (`null`) is recorded under its own name: it is the
    // previous turn's card being cleared, not this run's first projection.
    setDesktopAgentProjection: (projection: unknown) =>
      order.push(projection === null ? "projection-reset" : "projection"),
    isCodexOrClaudeModel: () => true,
    handleStreamEvent: () => null,
    startExternalRun: async (started: {
      onRunStarted?: (runId: string) => void | Promise<void>
      onProjection?: (projection: CodevalancheAgentStudioProjection) => void
    }) => {
      callbacks.onProjection = started.onProjection
      await started.onRunStarted?.(runId)
      started.onProjection?.({ ...approval, runId: "run_foreign" })
      assert.deepEqual(order, ["projection-reset", "persist-run-id", "route"], "another run's projection cannot own this route")
      started.onProjection?.(approval)
      return {
        ok: true,
        projection: buildCodevalancheAgentStudioProjection({ state: { ...createEmptyCodevalancheChatKernelState(), runId, status: "finished" }, events: [] }),
        finalText: "done",
        runId,
      }
    },
  } as unknown as Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0]

  await runAgentChatDesktopProtocolLifecycle(input)

  assert.deepEqual(errors, [], "the routing fixture must complete without a lifecycle failure")
  assert.deepEqual(
    order.slice(0, 4),
    ["projection-reset", "persist-run-id", "route", "projection"],
    "the newly mounted conversation must restore its live run before the first approval projection arrives",
  )
  assert.equal(registry.isActive(conversationKey), false, "the completed lifecycle releases its ownership")
  const settledOrder = [...order]
  callbacks.onProjection?.(approval)
  assert.deepEqual(order, settledOrder, "a delayed approval projection cannot publish after lifecycle ownership ends")
})
