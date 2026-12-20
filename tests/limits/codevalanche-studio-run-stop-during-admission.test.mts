/**
 * Lot G — G1 (TR-06 🟠): A STOP PRESSED WHILE THE RUN STARTS IS A STOP.
 *
 * `_build/audit-cod-20260926/TRACE/FINDINGS.txt` TR-06. The person pressed Stop
 * while the run was starting. The Studio kept that Stop until the run's id came
 * (`admissionCancelLatch`), and then did exactly what Stop does: the server
 * cancelled the run and the Studio let go of the turn. But the Studio client,
 * finding its signal aborted after the start (or after the turn was handed
 * over), asked the server to cancel a SECOND time; the run was already over, so
 * the server refused (`run_terminal:<id>:run.cancelled`), and the client answered
 * "Run admission was interrupted. The server has not confirmed cancellation; use
 * Stop for this task." with an invented `failed` run. The window put the prompt
 * back and showed that red sentence -- asking for a Stop button that was no
 * longer there -- while the conversation showed the run as stopped.
 *
 * The single Send returns the admitted run in its stream receipt. Stop owns
 * the server cancellation. Closing the start observer afterwards never asks
 * again, and losing model authority without a Stop leaves the admitted run alone.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "../_helpers/codevalancheStudioSendFixture.mts"

import { isAbortError } from "../../lib/ai/abort.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { applyAgentChatDesktopProtocolStreamEvent } from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { createStudioActiveRunRegistry } from "../../app/studio/_components/containers/useStudioRunController.ts"
import {
  createInitialStudioState,
  studioReducer,
  type StudioAction,
  type StudioState,
} from "../../app/studio/_state/studioReducer.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const RUN_ID = "run_tr06"
const STOP_TOAST = "Stopped before completion. Composer is ready for the next prompt."
type StopMoment = "before_the_run_id" | "while_the_turn_is_handed_over"

/**
 * The background service over a real run owner (in memory): each request
 * resumes the run as the API does, so a cancel of a run that is already over
 * is refused exactly as the server refuses it.
 */
function service() {
  const store = createInMemoryCodevalancheAgentEventStore()
  let tick = 0
  const deps = {
    store,
    providers: {
      "external-agent": { id: "external-agent", transport: "in_process" as const, execute: () => new Promise<never>(() => {}) },
    },
    now: () => `2026-09-26T04:00:${String(tick++).padStart(2, "0")}.000Z`,
    newId: (prefix: string) => (prefix === "run" ? RUN_ID : `${prefix}_${tick}`),
    runtimeIdentity: { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "22222222-2222-4222-8222-222222222222" },
  }
  const owner = () => createCodevalancheAgentRunOwner(deps)
  const answer = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } })
  const cancels: string[] = []

  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url instanceof Request ? url.url : url)
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {}
    if (path === studioRunsPath && init?.method === "POST") {
      const run = owner()
      run.startRun({
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_1", rootRef: "local:C:/repo", conversationId: "cwc_stop" },
        engine: { selectedModelId: "codex:gpt-5", source: "manual" },
        permissionMode: "ask",
        permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
      })

      const state = run.requestTool({
        capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: `external_${RUN_ID}`,
        toolInput: { workspaceRoot: "C:/repo", prompt: "Refactor the parser.", selectedModelId: "codex:gpt-5" },
      })
      const receipt = studioSendFrame("send_receipt", studioSendReceipt(
        init as Parameters<typeof studioSendReceipt>[0], RUN_ID, state,
      ))
      const signal = init.signal
      let abortStream: () => void
      return studioSendResponse(new ReadableStream({
        start: (stream) => {
          abortStream = () => stream.error(signal?.reason)
          signal?.addEventListener("abort", abortStream, { once: true })
          stream.enqueue(new TextEncoder().encode(receipt))
        },
        cancel: () => signal?.removeEventListener("abort", abortStream),
      }))
    }
    if (path.endsWith("/cancel")) {
      cancels.push(String(body.reason))

      try {
        const run = owner()
        run.resumeRun(RUN_ID)
        const state = run.requestCancel({ autoCancelIfSafe: body.autoCancelIfSafe === true, reason: String(body.reason) })
        return answer({ requestId: "cancel", ok: true, runId: RUN_ID, state })
      } catch (error) {
        return answer({ requestId: "cancel", ok: false, runId: RUN_ID, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (path.includes("/events")) {
      const events: CodevalancheAgentEvent[] = store.list(RUN_ID)
      return answer({ requestId: "events", ok: true, runId: RUN_ID, state: replayCodevalancheAgentRun(events), events })
    }
    if (path.endsWith("/run/stream") || path.endsWith("/run")) throw new Error(`a stopped start is never driven: ${path}`)
    throw new Error(`unexpected request: ${path}`)
  }
  return { fetchImpl, cancels, status: () => replayCodevalancheAgentRun(store.list(RUN_ID)).status }
}

/** One turn through the Studio's lifecycle, with the person's Stop pressed at `moment`, as the container carries it. */
async function turnStoppedDuringAdmission(t: { after: (fn: () => void) => void }, moment: StopMoment) {
  const net = service()
  const previousFetch = globalThis.fetch
  globalThis.fetch = net.fetchImpl as typeof fetch
  t.after(() => { globalThis.fetch = previousFetch })
  const conversationKey = "workspace_1:cwc_stop"
  const runContext = { workspaceId: "workspace_1", conversationId: "cwc_stop", conversationKey, selectedPath: null, projectContext: null }
  const draft = {
    id: "draft-stop", conversationId: runContext.conversationId, body: "Refactor the parser.", createdAt: "2026-09-26T04:00:00.000Z",
    attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "codex:gpt-5",
    modelChoice: { driverId: "codex", connectionId: "connection-1", modelId: "gpt-5", harnessId: "codex" },
    reasoningEffort: "medium", mode: "chat",
  }
  const registry = createStudioActiveRunRegistry()
  let state: StudioState = createInitialStudioState({ previewSession: null })
  const dispatch = (_key: string, action: StudioAction) => { state = studioReducer(state, action) }
  const seen = { restoredDrafts: 0, failedNotices: 0, errors: [] as string[], toasts: [] as string[], outcomes: [] as boolean[] }
  // The container's Stop (`handleStopAgentRun`): the server's cancel of this
  // run, awaited, and only once it is confirmed the turn is let go of.
  const pressStop = async () => {
    const response = await globalThis.fetch(`/api/codevalanche-desktop/agent/runs/${RUN_ID}/cancel`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "user", autoCancelIfSafe: true }),
    })
    const cancelled = await response.json() as { ok?: boolean; state?: { status?: string } }
    if (cancelled.ok && ["cancelled", "cancel_requested"].includes(String(cancelled.state?.status))) {
      registry.abort(conversationKey, "user_cancelled")
    }
  }
  let stopDuringStream: Promise<void> | undefined
  await runAgentChatDesktopProtocolLifecycle({
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext, workspaceRoot: "C:/repo", workspaceName: "Stop", activeRunKind: "native_full",
    activeStudioRunRegistry: registry,
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
    setError: (message: unknown) => { if (message) seen.errors.push(String(message)) },
    setStudioFeedbackToast: (toast: { message: string }) => { seen.toasts.push(toast.message) },
    setDesktopAgentProjection() {}, onProjectionRestored() {}, refreshDesktopAgentRunHistory() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: (key: string, assistantEntryId: string, event: CodevalancheAgentEvent) =>
      applyAgentChatDesktopProtocolStreamEvent({
        conversationKey: key, assistantEntryId, event,
        getConversationChatState: () => state.chat,
        dispatchChatActionForConversation: dispatch,
      }),
    checkpointLocalChatEntries() {},
    clearCheckpointLocalChatEntries() {},
    removeTransientLocalChatEntries: (key: string, entryIds: string[]) => dispatch(key, { type: "chat/removeLocalEntries", entryIds }),
    restoreSubmittedDraftToComposer: () => { seen.restoredDrafts += 1 },
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {},
    notifyRunCompleted: async () => {},
    notifyRunFailed: async () => { seen.failedNotices += 1 },
    writeDesktopAgentRunId() {},
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async (_context: unknown, completed: boolean) => { seen.outcomes.push(completed) },
    // The Stop pressed before the id came is carried out when it comes (`admissionCancelLatch.consume`).
    onServerRunStarted: async () => { if (moment === "before_the_run_id") await pressStop() },
    startExternalRun: (runOptions: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) =>
      startCodevalancheAgentStudioExternalRun({
        ...runOptions,
        onProjection: (projection) => {
          runOptions.onProjection?.(projection)
          if (moment === "while_the_turn_is_handed_over") stopDuringStream ??= pressStop()
        },
      }),
  } as never)
  await stopDuringStream
  return { seen, net, localEntries: () => state.chat.localEntries }
}

for (const moment of ["before_the_run_id", "while_the_turn_is_handed_over"] as const) {
  test(`a Stop pressed ${moment.replaceAll("_", " ")} shows the stopped turn: no error, no prompt put back`, async (t) => {
    const { seen, net, localEntries } = await turnStoppedDuringAdmission(t, moment)
    assert.equal(net.status(), "cancelled", "the server stopped the run")
    assert.deepEqual(net.cancels, ["user"], "the Stop handler is the sole cancellation owner")
    assert.deepEqual(seen.errors, [], "no 'the server has not confirmed cancellation' when it has")
    assert.equal(seen.restoredDrafts, 0, "the prompt is not put back: the turn was sent, then stopped")
    assert.equal(seen.failedNotices, 0)
    assert.deepEqual(seen.toasts, [STOP_TOAST], "the Stop's own words")
    assert.ok(localEntries().some((entry) => entry.role === "user" && entry.runId === RUN_ID), "the prompt stays, bound to its run")
    assert.ok(localEntries().some((entry) => entry.id === `desktop-stopped-assistant-${RUN_ID}`), "the stopped turn is kept, as any stopped turn")
  })
}

test("losing model authority after the Send receipt detaches without cancelling the admitted run", async () => {
  const net = service()
  const controller = new AbortController()
  const admitted: string[] = []
  await assert.rejects(startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo", prompt: "Refactor the parser.", conversationId: "cwc_stop", selectedModelId: "codex:gpt-5",
    fetchImpl: net.fetchImpl as never,
    signal: controller.signal,
    onRunStarted: (runId) => { admitted.push(runId); controller.abort("model_authority_changed") },
  }), (error) => error === "model_authority_changed")
  assert.deepEqual(admitted, [RUN_ID])
  assert.equal(net.status(), "running")
  assert.deepEqual(net.cancels, [])
})
