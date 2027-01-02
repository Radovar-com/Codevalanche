/**
 * Q50 / Q51 — leaving a conversation while its run works, and coming back.
 *
 * Measured on the installed 0.2.7811 (25 Sep 2026, run d6b58de3…: run.enter
 * 21:18:01Z, child.exited 21:18:34Z exit 0). The owner sent a prompt and
 * clicked New task two seconds later:
 *  - Q50: a toast said "Stopped before completion. Composer is ready for the
 *    next prompt." The run was never stopped; it finished normally.
 *  - Q51: back in the conversation, the row read "Working · 0s / Thinking…",
 *    then "Starting workspace run 0s", stuck, while the run kept working.
 */
import "./helpers/codevalancheLocalizationTestBundles.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { OperationAbortedError } from "../lib/ai/abort.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import {
  buildAgentChatDesktopProtocolFailureDecision,
  isAgentChatDesktopRunDetachAbort,
} from "../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createStudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import { CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE } from "../app/studio/_components/containers/studioRunContextGuard.ts"
import {
  readAgentChatWatchedRunEvidence,
  resolveAgentChatWatchedRunPresentation,
} from "../app/studio/_components/containers/agentChatWatchedRun.ts"
import { buildCodevalancheResponseTimelineParts } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { isAbortError } from "../lib/ai/abort.ts"
import { startCodevalancheAgentProtocolRun, requestCodevalancheAgentExternalRun, type CodevalancheAgentProtocolFetch } from "../lib/agent/codevalancheAgentProtocolClient.ts"
import { ClaudeCliModelIdValidationError } from "../lib/desktop/claudeCliInvocationIdentity.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "../lib/localization/codevalancheLocaleMessages.ts"
import { refreshCodevalancheLocalization } from "../lib/localization/codevalancheLocalizationRuntime.ts"
import { createDefaultCodevalancheDesktopSettings } from "../lib/desktop/codevalancheDesktopSettings.ts"

// Said, not drawn: the stopped turn already shows it, and a toast covered the composer.
const STOP_TOAST = "announcement: Stopped before completion."

test("T3: real protocol refusals use the canonical Claude model sentence in all eighteen banner languages", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const originalFetch = globalThis.fetch
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { href: "http://127.0.0.1:3000/", origin: "http://127.0.0.1:3000", hostname: "127.0.0.1", protocol: "http:" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  })
  let locale: string = "en", localeReads = 0, protocolRequests = 0
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: fakeWindow })
  globalThis.fetch = (async (url) => {
    assert.equal(String(url), "/api/codevalanche-desktop/settings", "only the synthetic settings authority is fetched")
    localeReads += 1
    return new Response(JSON.stringify({ ok: true, writable: true, settings: {
      ...createDefaultCodevalancheDesktopSettings(), localization: { uiLocale: locale, timeFormat: "system" },
    } }), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  const refuseNetwork: CodevalancheAgentProtocolFetch = async () => {
    protocolRequests += 1
    throw new Error("unsafe model must be refused before HTTP")
  }
  try {
    assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.length >= 18)
    for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
      locale = tag
      const snapshot = await refreshCodevalancheLocalization()
      assert.equal(snapshot.loaded, true, `${tag} settings were actually loaded`)
      assert.equal(snapshot.resolution.resolvedLocale, tag)
      const expected = createCodevalancheTranslator(tag).t("studio.runStatus.failureClaudeModelId")
      for (const operation of [
        () => startCodevalancheAgentProtocolRun({ workspaceRoot: "C:/fixture-t3", prompt: "unchanged prompt", selectedModelId: "claude:--dangerously-skip-permissions" }, refuseNetwork),
        () => requestCodevalancheAgentExternalRun({ runId: "run_t3", workspaceRoot: "C:/fixture-t3", prompt: "unchanged prompt", selectedModelId: "claude:opaque\n--dangerously-skip-permissions" }, refuseNetwork),
      ]) {
        let refusal: unknown
        try { await operation() } catch (error) { refusal = error }
        assert.ok(refusal instanceof ClaudeCliModelIdValidationError)
        const decision = buildAgentChatDesktopProtocolFailureDecision({ error: refusal, isAbortError: false })
        assert.equal(decision.kind, "failure")
        if (decision.kind !== "failure") throw new Error("expected the real banner failure decision")
        assert.equal(decision.errorMessage, expected, `${tag}: the banner uses the existing canonical sentence`)
        assert.equal(decision.errorMessage.includes("claude_model_id_invalid"), false)
        assert.equal(decision.errorMessage.includes("dangerously"), false)
      }
    }
    assert.ok(localeReads >= 18)
    assert.equal(protocolRequests, 0)
  } finally {
    locale = "en"
    await refreshCodevalancheLocalization()
    globalThis.fetch = originalFetch
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

test("a context-change abort is a detach, not a stop; the person's Stop still is a stop", () => {
  const leave = new OperationAbortedError(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE)
  assert.equal(isAgentChatDesktopRunDetachAbort({ error: leave, abortReason: CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE }), true)
  assert.equal(isAgentChatDesktopRunDetachAbort({ error: new DOMException(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE, "AbortError") }), true)
  assert.deepEqual(
    buildAgentChatDesktopProtocolFailureDecision({ error: leave, isAbortError: true, abortReason: CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE }),
    { kind: "detached" },
  )
  const stop = new OperationAbortedError("user_cancelled")
  assert.equal(isAgentChatDesktopRunDetachAbort({ error: stop, abortReason: "user_cancelled" }), false)
  const decision = buildAgentChatDesktopProtocolFailureDecision({ error: stop, isAbortError: true, abortReason: "user_cancelled" })
  assert.equal(decision.kind, "abort")
  assert.deepEqual(decision.kind === "abort" && decision.toast, { kind: "success", message: "Stopped before completion.", presentation: "announcement" })
  // An abort nobody pressed Stop for is not confirmed by anything on screen: it is still shown.
  const other = buildAgentChatDesktopProtocolFailureDecision({ error: new DOMException("Aborted", "AbortError"), isAbortError: true })
  assert.deepEqual(other.kind === "abort" && other.toast, { kind: "success", message: "Stopped before completion." })
  // The server-confirmed cancellation path (projection `cancelled`) is unchanged.
  const cancelled = buildAgentChatDesktopProtocolFailureDecision({ error: new DOMException("Stopped before completion.", "AbortError"), isAbortError: true })
  assert.equal(cancelled.kind, "abort")
})

const context = { workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A", selectedPath: null, projectContext: null }
const draft = {
  id: "draft-A1", conversationId: "A", body: "Add a header.", createdAt: "2026-09-24T21:17:59.000Z",
  attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "codex:gpt-6-astra",
  modelChoice: { driverId: "codex", connectionId: "codex-account", modelId: "gpt-6-astra", harnessId: "codex" },
  nativePermission: { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } },
  reasoningEffort: "medium", mode: "chat",
}

function lifecycleHarness(options: {
  admitted: boolean
  /**
   * Live bug #1 (9 Oct 2026): how the stream lets go when its signal is
   * aborted. A real fetch rejects with the signal's reason ITSELF -- here the
   * bare string the registry aborts with -- not with an AbortError.
   */
  rejectsWithBareReason?: boolean
}) {
  const registry = createStudioActiveRunRegistry()
  const record = {
    toasts: [] as string[],
    errors: [] as string[],
    outcomes: [] as boolean[],
    failedNotices: 0,
    checkpointClears: 0,
    restoredDrafts: 0,
  }
  let admittedResolve: () => void = () => {}
  const admitted = new Promise<void>((resolve) => { admittedResolve = resolve })
  const input = {
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext: context, workspaceRoot: "C:/fixture", workspaceName: "Fixture", activeRunKind: "native_full",
    activeStudioRunRegistry: registry,
    getConversationChatState: () => ({ runningElapsedMs: 0, runningStatusLabel: "" }),
    dispatchChatActionForConversation: () => {},
    clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
    setError: (message: string | null) => { if (message) record.errors.push(message) },
    setStudioFeedbackToast: (toast: { message: string; presentation?: string }) => { record.toasts.push(`${toast.presentation ?? "toast"}: ${toast.message}`) },
    setDesktopAgentProjection() {}, onProjectionRestored() {}, refreshDesktopAgentRunHistory() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: () => null,
    checkpointLocalChatEntries() {},
    clearCheckpointLocalChatEntries: () => { record.checkpointClears += 1 },
    removeTransientLocalChatEntries() {},
    restoreSubmittedDraftToComposer: () => { record.restoredDrafts += 1 },
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {},
    notifyRunCompleted: async () => {},
    notifyRunFailed: async () => { record.failedNotices += 1 },
    writeDesktopAgentRunId() {},
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async (_context: unknown, completed: boolean) => { record.outcomes.push(completed) },
    startExternalRun: async (runOptions: { onRunStarted: (id: string) => Promise<void>; signal: AbortSignal }) => {
      if (options.admitted) await runOptions.onRunStarted("run-d6b58de3")
      admittedResolve()
      // The live stream: it ends only when the view lets go of it.
      await new Promise<void>((_resolve, reject) => {
        const abort = () => reject(options.rejectsWithBareReason
          ? runOptions.signal.reason
          : new OperationAbortedError(String(runOptions.signal.reason)))
        if (runOptions.signal.aborted) abort()
        else runOptions.signal.addEventListener("abort", abort, { once: true })
      })
      throw new Error("unreachable")
    },
  }
  return { registry, record, input, admitted }
}

test("Q50: leaving the conversation 2 s after sending announces nothing and settles nothing; the run goes on", async () => {
  const { registry, record, input, admitted } = lifecycleHarness({ admitted: true })
  const running = runAgentChatDesktopProtocolLifecycle(input as never)
  await admitted
  // New task opens another workspace: the chat container unmounts and lets go of its streams.
  registry.abortAll(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE)
  await running
  assert.deepEqual(record.toasts, [], "no false 'Stopped before completion' toast")
  assert.deepEqual(record.outcomes, [], "no outcome is reported for a run that is still going")
  assert.equal(record.failedNotices, 0)
  assert.equal(record.checkpointClears, 0, "the sent prompt stays on screen for the view that re-attaches")
  assert.deepEqual(record.errors, [])
})

test("Q50: the person's own Stop still says it stopped", async () => {
  const { registry, record, input, admitted } = lifecycleHarness({ admitted: true })
  const running = runAgentChatDesktopProtocolLifecycle(input as never)
  await admitted
  registry.abort(context.conversationKey, "user_cancelled")
  await running
  assert.deepEqual(record.toasts, [STOP_TOAST])
  assert.deepEqual(record.outcomes, [false])
})

test("live bug #1: a real fetch lets go of a left run with the bare reason; that is still a detach", () => {
  // What a fetch (Chromium, undici) rejects with when its signal is aborted
  // with a string reason: the string, not an AbortError.
  const reason = CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE
  assert.equal(isAbortError(reason), false, "the shape no AbortError check recognises")
  assert.deepEqual(buildAgentChatDesktopProtocolFailureDecision({ error: reason, isAbortError: isAbortError(reason), abortReason: reason }), { kind: "detached" })
  const stop = buildAgentChatDesktopProtocolFailureDecision({ error: "user_cancelled", isAbortError: false, abortReason: "user_cancelled" })
  assert.equal(stop.kind, "abort", "the person's Stop delivered the same way is still a stop")
  // A failure that merely happens after an abort is not the abort.
  assert.equal(buildAgentChatDesktopProtocolFailureDecision({ error: new Error("stream_run_failed_500"), isAbortError: false, abortReason: reason }).kind, "failure")
})

test("live bug #1: leaving the project after sending does not put the sent words back into the composer", async () => {
  // Installed 0.2.8863, 9 Oct 2026: run bd8dbf79 sent 06:04:22Z; the owner went
  // to another project; at 06:05:40Z the saved draft of the conversation got
  // the sent words back (with the sent draft's id as its admission key) and
  // the user's line left the transcript; the run finished ok at 06:06:22Z. On
  // return the composer showed the message already sent.
  const { registry, record, input, admitted } = lifecycleHarness({ admitted: true, rejectsWithBareReason: true })
  const running = runAgentChatDesktopProtocolLifecycle(input as never)
  await admitted
  registry.abortAll(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE)
  await running
  assert.equal(record.restoredDrafts, 0, "the sent words are not restored into the composer")
  assert.equal(record.checkpointClears, 0, "the sent line stays in the transcript")
  assert.equal(record.failedNotices, 0, "the run is not announced failed")
  assert.deepEqual(record.errors, [])
  assert.deepEqual(record.toasts, [])
  assert.deepEqual(record.outcomes, [], "no outcome for a run that is still going")
})

test("live bug #1: the person's Stop delivered as the bare reason still says it stopped and restores nothing", async () => {
  const { registry, record, input, admitted } = lifecycleHarness({ admitted: true, rejectsWithBareReason: true })
  const running = runAgentChatDesktopProtocolLifecycle(input as never)
  await admitted
  registry.abort(context.conversationKey, "user_cancelled")
  await running
  assert.deepEqual(record.toasts, [STOP_TOAST])
  assert.deepEqual(record.outcomes, [false])
  assert.equal(record.restoredDrafts, 0)
  assert.equal(record.failedNotices, 0)
})

test("Q50: a leave that lands while the start is still being admitted is not announced either", async () => {
  const { registry, record, input } = lifecycleHarness({ admitted: false })
  // The start was sent (the server may admit it and run it); the view lets go
  // before any run id came back.
  const running = runAgentChatDesktopProtocolLifecycle(input as never)
  registry.abortAll(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE)
  await running
  assert.deepEqual(record.toasts, [], "no stop toast")
  assert.deepEqual(record.outcomes, [], "the view does not settle a start the server may have admitted")
  assert.equal(record.failedNotices, 0)
})

function event(seq: number, ts: string, kind: CodevalancheAgentEvent["kind"], payload: Record<string, unknown> = {}): CodevalancheAgentEvent {
  return { v: 1, runId: "run-d6b58de3", seq, ts, kind, payloadV: 1, payload }
}

const RUN_EVENTS: CodevalancheAgentEvent[] = [
  event(1, "2026-09-24T21:18:01.397Z", "run.started"),
  event(2, "2026-09-24T21:18:01.460Z", "tool.requested", { toolCallId: "external_run", capabilityId: "external_agent.run", providerId: "external-agent" }),
  event(3, "2026-09-24T21:18:01.702Z", "tool.started", { toolCallId: "external_run", capabilityId: "external_agent.run", providerId: "external-agent" }),
  event(4, "2026-09-24T21:18:09.000Z", "tool.stdout", {
    toolCallId: "external_run", capabilityId: "external_agent.run", providerId: "external-agent",
    chunk: `${JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId: "msg_1", text: "Added a header", done: false })}\n`,
  }),
]

test("Q51: a watched run counts from its own start and names what it is doing", () => {
  const evidence = readAgentChatWatchedRunEvidence({ runId: "run-d6b58de3", events: RUN_EVENTS })
  assert.equal(evidence.startedAt, "2026-09-24T21:18:01.397Z")
  assert.equal(evidence.label, "Receiving response...")
  const nowMs = Date.parse("2026-09-24T21:18:13.397Z")
  const watched = resolveAgentChatWatchedRunPresentation({
    evidence, projectionRunId: "run-d6b58de3", projectionRunning: true, lifecycleAttached: false, nowMs,
  })
  assert.equal(watched.active, true)
  assert.equal(watched.elapsedMs, 12_000, "12 s since the run's own start, not 0 s")
  assert.equal(watched.label, "Receiving response...")

  // Before the agent has said anything its process may still be starting: the row says so, for as long as it takes.
  const early = readAgentChatWatchedRunEvidence({ runId: "run-d6b58de3", events: RUN_EVENTS.slice(0, 3) })
  assert.equal(early.label, "Starting desktop agent...")
})

test("Q51: an attached run, a finished run or another run's evidence leaves the row to its owner", () => {
  const evidence = readAgentChatWatchedRunEvidence({ runId: "run-d6b58de3", events: RUN_EVENTS })
  const nowMs = Date.parse("2026-09-24T21:18:13.397Z")
  const base = { evidence, projectionRunId: "run-d6b58de3", projectionRunning: true, lifecycleAttached: false, nowMs }
  assert.equal(resolveAgentChatWatchedRunPresentation({ ...base, lifecycleAttached: true }).active, false)
  assert.equal(resolveAgentChatWatchedRunPresentation({ ...base, projectionRunning: false }).active, false)
  assert.equal(resolveAgentChatWatchedRunPresentation({ ...base, projectionRunId: "run-other" }).active, false)
  assert.equal(resolveAgentChatWatchedRunPresentation({ ...base, evidence: null }).active, false)
  // A start in the future (clock skew) is not a negative age.
  const skewed = resolveAgentChatWatchedRunPresentation({ ...base, nowMs: Date.parse("2026-09-24T21:18:00.000Z") })
  assert.equal(skewed.elapsedMs, null)
})

test("Q51: the returned-to conversation's live row reads the real age, not 'Starting workspace run 0s'", () => {
  const state = {
    ...createEmptyCodevalancheAgentRunState(),
    runId: "run-d6b58de3",
    status: "running_external_agent",
    toolCalls: [{ toolCallId: "external_run", capabilityId: "external_agent.run", status: "running", input: {} }],
  }
  const projection = buildCodevalancheAgentStudioProjection({ state: state as never, events: RUN_EVENTS })
  const evidence = readAgentChatWatchedRunEvidence({ runId: "run-d6b58de3", events: RUN_EVENTS })
  const watched = resolveAgentChatWatchedRunPresentation({
    evidence, projectionRunId: projection.runId, projectionRunning: true, lifecycleAttached: false,
    nowMs: Date.parse("2026-09-24T21:18:31.397Z"),
  })
  // The container's own fallback chain for the row (AgentChatContainer.tsx):
  // the lifecycle's label (none: nothing on this screen sent the turn), then
  // the watched run's, then "Starting workspace run".
  const lifecycleLabel = ""
  const model = buildCodevalancheResponseTimelineParts({
    projection,
    runHistory: [],
    isRunningAgent: true,
    runningMode: "write",
    runningStatusLabel: lifecycleLabel || watched.label || "Starting workspace run",
    runningElapsedMs: watched.elapsedMs ?? 0,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  })
  const text = JSON.stringify(model)
  assert.ok(text.includes("30s"), text)
  assert.equal(text.includes("Starting workspace run"), false, text)
})
