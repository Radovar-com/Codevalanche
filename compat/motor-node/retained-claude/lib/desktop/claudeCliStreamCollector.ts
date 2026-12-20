import { createClaudeCliStreamEventHandler } from "./claudeCliStreamEvents.ts"
import type { ClaudeCliRateLimit, ClaudeCliUsageTelemetry, ClaudeCliStreamIdentityFailure } from "./claudeCliStreamUsageProjection.ts"
import { mergeClaudeCliRequestUsage, readClaudeCliRetainedContextTokens } from "./claudeCliStreamUsageProjection.ts"
import { buildCodevalancheHarnessContextEnvelope } from "../../../../../lib/agent/codevalancheAgentContextOccupancy.ts"
import { resolveClaudeCliPreReportModelWindow } from "./claudeCliPreReportModelWindow.ts"
import { createClaudeCliAutoCompactionWatch } from "./claudeCliAutoCompaction.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"
export type { ClaudeCliRateLimit, ClaudeCliUsageTelemetry, ClaudeCliStreamIdentityFailure } from "./claudeCliStreamUsageProjection.ts"

import { redactExternalAgentText } from "../../../../../lib/agent/codevalancheAgentExternalAgentRun.ts"
import { createExternalAgentDiagnosticTail, redactExternalAgentDiagnosticText } from "../../../../../lib/agent/codevalancheAgentExternalAgentRunHelpers.ts"
import {
  formatCodevalancheAgentChildActivityEnvelope,
  type CodevalancheAgentChildActivity,
} from "../../../../../lib/agent/codevalancheAgentChildActivityEnvelope.ts"
import {
  type CodevalancheAgentPlanActivity,
  codevalancheAgentPlansEqual,
  formatCodevalancheAgentPlanEnvelope,
  type CodevalancheAgentPlanStep,
} from "../../../../../lib/agent/codevalancheAgentPlanEnvelope.ts"
import {
  buildCodevalancheHarnessGenerationSpeedEnvelope,
  buildCodevalancheHarnessTransportErrorEnvelope,
  createCodevalancheSteerPickupTracker,
} from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import type { CodevalancheAgentRunOwnerStreamEmitter } from "../../../../../lib/agent/codevalancheAgentRunOwner.ts"
import type { CodevalancheAgentUserQuestion } from "../../../../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { claudeCliExecutedModelMatches, createClaudeCliExecutedModelIdentity } from "../../../../../lib/desktop/claudeCliInvocationIdentity.ts"
import { isClaudeAsyncLaunchReceipt, readClaudeNativeBackgroundChildIds, readClaudeTaskNotificationChildEnd } from "./claudeCliNativeChildEnd.ts"
import {
  type CodevalancheDesktopProviderUsageWindow,
} from "../../../../../lib/desktop/codevalancheDesktopUsageStore.ts"
import { isRecord, parseJsonObjectsInLine } from "./claudeCliRunHelperUtils.ts"
import { createClaudeCliStreamJsonShadowValidation } from "./claudeCliStreamJsonAdapter.ts"
import { CLAUDE_CLI_RETRY_FRAME_WITHOUT_DETAIL, readClaudeCliTransportRetryFrame } from "./claudeCliFailureReport.ts"
import { createClaudeCliTurnAnswer } from "./claudeCliTurnAnswer.ts"
import type { ClaudeCliStreamCollectorOptions } from "./claudeCliStreamCollectorOptions.ts"
import {
  CLAUDE_PROVIDER_SESSION_UUID_EXACT_PATTERN,
  redactClaudeProviderSessionIds,
  readClaudeIdentityValue,
  readClaudeNativeChildStarts,
  readClaudeNativeChildResults,
  readClaudeNativeChildStep,
} from "./claudeCliStreamEventReaders.ts"
export { redactClaudeProviderSessionIds } from "./claudeCliStreamEventReaders.ts"
export { readClaudeAskUserQuestionBlock } from "./claudeCliAskUserQuestion.ts"
import { createClaudeCliSteerReplayReceipts } from "./claudeCliSteerReplayReceipts.ts"

/**
 * Lot G — G2 (REL-03): at most one answer-text write per this many ms while a
 * Claude answer streams, about ten a second: enough for text to read as typed,
 * and a bounded share of the event loop for the journal's durable appends.
 */
const CLAUDE_ASSISTANT_DELTA_WINDOW_MS = 100
/** The statuses in which Claude Code says a task (a command or a subagent) has ended. */
export const CLAUDE_CLI_TASK_END_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "stopped", "killed"])

export function createClaudeCliStreamCollector(
  ownerEmit: CodevalancheAgentRunOwnerStreamEmitter,
  options: ClaudeCliStreamCollectorOptions = {},
) {
  const now = options.now ?? (() => Date.now())
  const shadowValidation = createClaudeCliStreamJsonShadowValidation(options.onShadowValidationFailure)
  // Lot G — G2 (REL-03): every write below is one durable journal transaction
  // on the sidecar's only thread. Each one first writes any answer text still
  // held back by `queueAssistantDelta`, so the journal keeps the stream's order.
  const emit: CodevalancheAgentRunOwnerStreamEmitter = {
    started: () => { flushAssistantDelta(); ownerEmit.started() },
    stdout: (chunk) => { flushAssistantDelta(); ownerEmit.stdout(chunk) },
    stderr: (chunk) => { flushAssistantDelta(); ownerEmit.stderr(chunk) },
    evidence: (input) => { flushAssistantDelta(); ownerEmit.evidence(input) },
    approvalRequested: (input) => { flushAssistantDelta(); ownerEmit.approvalRequested(input) },
    exited: (exitCode) => { flushAssistantDelta(); ownerEmit.exited(exitCode) },
  }
  let heldAssistantDelta: { itemId: string; text: string } | null = null
  let assistantDeltaWindow: ReturnType<typeof setTimeout> | null = null
  // Codevalanche's OWN observations. `providerTiming` republishes the CLI's numbers,
  // which are identical whether or not Codevalanche is in the path — by
  // construction, they cannot measure the cost of going through Codevalanche. These
  // four can: spawn -> first byte is Codevalanche's setup plus the CLI's start, and
  // first byte -> first token is decode. Neither is visible to the provider.
  let firstByteAtMs: number | null = null
  let firstTokenAtMs: number | null = null
  let firstModelOutputReported = false
  const reportFirstModelOutput = (source: Parameters<NonNullable<typeof options.onFirstModelOutput>>[0]) => {
    if (firstModelOutputReported) return
    firstModelOutputReported = true
    // A reporter: it may never take the run down with it.
    try { options.onFirstModelOutput?.(source) } catch { reportLegacyClaudeFailure("first-model-output-reporter") }
  }
  // The collector is constructed BEFORE the child is spawned at the real call
  // site, so the stamp cannot always be an option. `markSpawned()` lets the
  // caller supply it at the actual moment; the option stays for callers that
  // already know it.
  let spawnedAtMs: number | null = typeof options.spawnedAtMs === "number" ? options.spawnedAtMs : null
  const sinceSpawn = (at: number | null): number | null =>
    at === null || spawnedAtMs === null ? null : at - spawnedAtMs
  let stdoutPending: string[] = [] // stdout after the last line end, as it arrived
  // Lot fidelitate F1/F2/F9 (9 Oct 2026): the answer is every text block the
  // model wrote, in order, as the person watched it stream; never only the
  // CLI's `result`, its last block (`claudeCliTurnAnswer.ts`).
  const answer = createClaudeCliTurnAnswer()
  let messageId = "claude-message"
  let sessionId: string | null = null
  let sessionIdConflict = false
  let cliVersion: string | null = null
  /** Stop and redirect without `priority:"now"`: the next result may be the turn the run's own interrupt aborted. */
  let redirectInterruptExpected = false
  let cliVersionConflict = false
  const executedModelIdentity = createClaudeCliExecutedModelIdentity()
  let evidenceCount = 0
  let failure: string | null = null
  // F3/F4: the failure above is the CLI's own words (an error `result` that
  // said something), not a sentence of Codevalanche's.
  let failureInCliWords = false
  let restrictedToolFailure: string | null = null
  let continuationFailure: "provider_session_id_invalid" | "provider_session_id_conflict" | null = null
  let rateLimit: ClaudeCliRateLimit | null = null
  let rateLimitWindows: CodevalancheDesktopProviderUsageWindow[] | null = null
  let usageTelemetry: ClaudeCliUsageTelemetry | null = null
  let retainedContextTokens: number | null = null
  let providerReportedContextWindowTokens: number | null = null
  // W3-F4/F5: null on every cloud route, so every branch below that consults it
  // is inert there.
  const localEngine = options.localEngine ?? null
  const windowRoute = options.modelWindowRoute ?? null
  // #52 / W6 item 11: the window shown until this run's own result names one (see the module).
  const { nativeWindowRoute, gatewayWindowRoute, learnedWindowTokens, learnedWindowIsLearned } = resolveClaudeCliPreReportModelWindow(windowRoute, Boolean(localEngine), options.usageEnv)
  const autoCompaction = createClaudeCliAutoCompactionWatch(nativeWindowRoute ? windowRoute : null, options.usageEnv) // #141: learned threshold, compaction frames
  // F5 (10 Oct 2026): the latest main-thread request's own prompt, from its
  // stream events. A `result`'s usage is the SUM of its turn's requests, so it
  // is the context only for a turn of one request; a compaction with no
  // request after it leaves no reading of the context it produced.
  let requestUsage: Record<string, unknown> | null = null
  let requestContextTokens: number | null = null
  let turnRequestCount = 0
  let turnCompacted = false
  function observeRequestUsage(usage: unknown) {
    if (!isRecord(usage)) return
    requestUsage = mergeClaudeCliRequestUsage(requestUsage, usage)
    const tokens = readClaudeCliRetainedContextTokens(requestUsage)
    if (!tokens || tokens === requestContextTokens) return
    requestContextTokens = tokens
    const window = localEngine ? localEngine.effectiveWindowTokens ?? localEngine.maxWindowTokens ?? null : providerReportedContextWindowTokens
    emit.stdout(`${buildCodevalancheHarnessContextEnvelope({ source: "claude_cli", activeContextTokens: tokens, effectiveWindowTokens: window ?? learnedWindowTokens, ...autoCompaction.learnedThreshold(),
      ...(gatewayWindowRoute && (window ?? learnedWindowTokens) !== null ? { windowSource: "harness_default" as const }
        : window === null && learnedWindowTokens !== null && learnedWindowIsLearned ? { windowSource: "learned" as const } : {}) })}\n`)
  }
  let emittedDone = false
  let sawSuccessfulTerminalResult = false
  let terminalResultObserved = false
  let inFlightMessageIdAtLastSteer: string | null = null
  let inputDrainedAfterMissingReplay = false
  /** C4: steers owed a native receipt (replay or `user_message_uuid(s)`), when the CLI replays user messages. */
  const replayReceipts = createClaudeCliSteerReplayReceipts({ turn: () => ({ count: turnCount, id: formatTurnId(turnCount + 1) }),
    onPickedUp: (pickup) => options.onSteerPickedUp?.(pickup) })
  let nonRetryableTransportReported = false
  let turnCount = 0
  /** F-12: steers still owed a picked-up record. */
  const steerPickups = createCodevalancheSteerPickupTracker()
  let malformedOutputObserved = false
  let streamIdentityBound = options.expectedIdentity === undefined
  let streamIdentityFailure: ClaudeCliStreamIdentityFailure | null = null
  let userQuestion: { requestId: string; questions: CodevalancheAgentUserQuestion[] } | null = null
  // Every AskUserQuestion request of the turn, in the order asked: the card
  // shows them all (owner, 9 Oct 2026, #31: a second question is shown too).
  const userQuestionRequests: Array<{ requestId: string; questions: CodevalancheAgentUserQuestion[] }> = []
  const nativeChildren = new Map<string, Omit<CodevalancheAgentChildActivity, "format" | "source" | "status">>()
  // Defect 10 (claudeCliNativeChildEnd.ts): background children still owed the
  // CLI's task_notification; children that already reported, kept so a later
  // `stopped` can still correct what the panel says about them.
  const nativeBackgroundChildIds = new Set<string>()
  const settledNativeChildren = new Map<string, { child: Omit<CodevalancheAgentChildActivity, "format" | "source" | "status">; status: CodevalancheAgentChildActivity["status"] }>()
  const nativeChildSessions = new Map<string, string>()
  const nativeBackgroundTasks = new Set<string>()
  // W2-A04: the harness's own one-line description per background task id, so
  // the run can SAY what is still running instead of showing a bare count.
  // `background_tasks_changed` carries `description`; `task_started` does too.
  const nativeBackgroundTaskDescriptions = new Map<string, string>()
  // BUGURI-LIVE-20261009 #8: the harness's own `task_type` per task id. A
  // subagent (`local_agent`, `local_workflow`) is finite work that reports
  // back; only a shell command (`local_bash`) can be a server that never does.
  const nativeBackgroundTaskTypes = new Map<string, string>()
  const recordTaskType = (id: string, value: unknown) => {
    if (typeof value === "string" && value.trim()) nativeBackgroundTaskTypes.set(id, value.trim())
  }
  // F3 (live #14): what an adopted child still runs from an earlier turn. It
  // keeps the child alive for the next run; it never holds this turn open.
  const inheritedBackgroundTasks = new Map<string, { id: string; description: string | null; taskType: string | null }>()
  /** A task the CLI said ended (a notification or a patch): no longer pending, and no longer holding the turn. */
  const endNativeBackgroundTask = (id: string) => {
    inheritedBackgroundTasks.delete(id)
    nativeBackgroundTasks.delete(id)
    nativeBackgroundTaskDescriptions.delete(id)
    nativeBackgroundTaskTypes.delete(id)
    if (foregroundCommandWatch?.taskId === id) foregroundCommandWatch = null
  }
  /**
   * W2-A04: a turn whose `result` arrived while native background work was
   * still pending, and which was therefore answered "continue".
   *
   * Set on that result, cleared by the NEXT frame of any kind — a notification,
   * a new turn, anything. So it is true exactly while the run is waiting on a
   * notification that may never come, which is what the bounded hold times.
   */
  let backgroundHoldPending = false
  let backgroundHoldRelease: {
    taskCount: number
    tasks: readonly { id: string; description: string | null }[]
  } | null = null
  /**
   * W2-A04: the foreground command currently holding the turn.
   *
   * `task_started` with `is_backgrounded: false` and `task_type: "local_bash"`
   * opens it (a foreground subagent is never "a command", BUGURI-LIVE #2); the
   * matching `task_notification`, the CLI's own promotion to background
   * (`task_updated {is_backgrounded: true}`) or a terminal `task_updated`
   * status closes it. Reproduced on
   * claude.exe 2.1.268: a foreground `node server.mjs` holds the Bash tool for
   * its whole 120 s timeout emitting nothing but `tool_progress`.
   */
  let foregroundCommandWatch: { taskId: string; description: string | null } | null = null

  const snapshotBackgroundTasks = (): readonly { id: string; description: string | null }[] =>
    [...nativeBackgroundTasks].map(id => ({
      id,
      description: nativeBackgroundTaskDescriptions.get(id) ?? null,
    }))
  // codevalanche.agent_plan.v1: TodoWrite's declared steps, plus the current
  // top-level tool's target as a one-line activity — so the transcript never
  // has to fall back to a bare "Working" pill while this run has no plan yet.
  const AGENT_PLAN_ID = "claude_todo_plan"
  let planSteps: CodevalancheAgentPlanStep[] = []
  let planCurrentStepId: string | null = null
  let planActivity: CodevalancheAgentPlanActivity | null = null
  let lastEmittedPlan: { steps: CodevalancheAgentPlanStep[]; currentStepId: string | null; activity: CodevalancheAgentPlanActivity | null } | null = null
  let activeTopLevelToolUseId: string | null = null
  const stderrTail = createExternalAgentDiagnosticTail()
  const sensitiveSessionIds = new Set(options.sensitiveSessionIds
    ?.filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.toLowerCase()) ?? [])

  /**
   * Claude Code has no turn identifier, so a turn is named by the session it
   * belongs to and its ordinal within that session. Both halves come off the
   * wire, and the ordinal is checkable against the `result` frames.
   */
  function formatTurnId(ordinal: number): string {
    const session = sessionIdConflict ? null : sessionId
    return session ? `${session}#${ordinal}` : `#${ordinal}`
  }

  function observeSessionId(value: unknown) {
    if (typeof value !== "string" || !value.trim()) return
    const observed = value.trim().toLowerCase()
    if (!CLAUDE_PROVIDER_SESSION_UUID_EXACT_PATTERN.test(observed)) {
      sessionIdConflict = true
      continuationFailure = "provider_session_id_invalid"
      return
    }
    sensitiveSessionIds.add(observed)
    if (sessionId && sessionId.toLowerCase() !== observed) {
      sessionIdConflict = true
      continuationFailure = "provider_session_id_conflict"
      return
    }
    if (!sessionIdConflict) sessionId = value.trim()
  }

  function redactSessionText(value: string): string {
    return redactClaudeProviderSessionIds(value, sensitiveSessionIds)
  }
  function flushStderr() {
    const text = stderrTail.finish()
    if (text && streamIdentityBound && !streamIdentityFailure) emit.stderr(redactSessionText(text))
  }

  function emitAssistantDelta(text: string, done: boolean) {
    emit.stdout(`${JSON.stringify({
      format: "codevalanche.assistant_delta.v1",
      source: "claude_cli",
      itemId: messageId,
      text: redactExternalAgentText(text),
      done,
    })}\n`)
  }

  // Lot G — G2 (REL-03): a text delta is a few characters, and each one was its
  // own journal write, so the whole app lagged while an answer streamed. The
  // first delta after a quiet spell is still written at once; later ones are
  // joined, one write per CLAUDE_ASSISTANT_DELTA_WINDOW_MS at most, and never
  // across two messages. The same text, in the same order, in fewer writes.
  function queueAssistantDelta(text: string) {
    if (heldAssistantDelta && heldAssistantDelta.itemId !== messageId) flushAssistantDelta()
    if (heldAssistantDelta) heldAssistantDelta.text += text
    else heldAssistantDelta = { itemId: messageId, text }
    if (!assistantDeltaWindow) flushAssistantDelta()
  }

  function flushAssistantDelta() {
    const held = heldAssistantDelta
    if (!held) return
    heldAssistantDelta = null
    if (assistantDeltaWindow) clearTimeout(assistantDeltaWindow)
    assistantDeltaWindow = setTimeout(closeAssistantDeltaWindow, CLAUDE_ASSISTANT_DELTA_WINDOW_MS)
    assistantDeltaWindow.unref?.()
    ownerEmit.stdout(`${JSON.stringify({
      format: "codevalanche.assistant_delta.v1",
      source: "claude_cli",
      itemId: held.itemId,
      text: redactExternalAgentText(held.text),
      done: false,
    })}\n`)
  }

  function closeAssistantDeltaWindow() {
    assistantDeltaWindow = null
    try {
      flushAssistantDelta()
    } catch {
      // A timer has no caller to hand this to. The run owner already drops
      // output that arrives after the run ended, and the text is still in
      // the collector's answer, which the finished turn keeps.
      reportLegacyClaudeFailure("assistant-delta-flush")
    }
  }

  function failStreamIdentity(identityFailure: ClaudeCliStreamIdentityFailure): false {
    if (streamIdentityFailure) return false
    streamIdentityFailure = identityFailure
    options.expectedIdentity?.abort()
    return false
  }

  function verifyStreamIdentity(event: Record<string, unknown>): boolean {
    const expected = options.expectedIdentity
    if (!expected) return true
    if (streamIdentityFailure) return false
    const type = typeof event.type === "string" ? event.type : ""
    const isInit = type === "system" && event.subtype === "init"
    const isPreInitRateLimit = !streamIdentityBound
      && type === "rate_limit_event"
      && isRecord(event.rate_limit_info)
    // Claude Code may announce that it is requesting work before it repeats
    // the model-bearing init frame. This is control-plane progress, not model
    // output, and it is safe to admit only after the server-owned session has
    // matched. The later init frame remains the sole binding for the model.
    const isPreInitRequestingStatus = !streamIdentityBound
      && type === "system"
      && event.subtype === "status"
      && event.status === "requesting"
    // Claude Code 2.1.247 runs the user's configured hooks BEFORE it prints
    // the init frame, and reports each one as `system/hook_started` and
    // `system/hook_response`. Those frames carry no model output either; a
    // machine with any hook configured had every run refused here with
    // "emitted a stream event before binding" (measured 2026-09-02 against
    // the owner's CLI). The session is still checked whenever the frame
    // names one — hook_response carries none — and init stays the only
    // frame that binds the model.
    const isPreInitHookFrame = !streamIdentityBound
      && type === "system"
      && (event.subtype === "hook_started" || event.subtype === "hook_response")
    // Any other `system` frame before init is control-plane too (status
    // values other than `requesting`, `compact_boundary` on a resumed and
    // compacted session, frames newer CLIs add): none of them carries model
    // output. The owner's resumed Opus 5 turn on 2026-09-03 was refused with
    // "emitted a stream event before binding" on exactly such a frame. The
    // session is still checked whenever the frame names one.
    const isPreInitSystemFrame = !streamIdentityBound
      && type === "system"
      && !isInit
    // Only model output must wait for init. Any other named frame is
    // control-plane, including frames newer CLIs add (`command_lifecycle`,
    // Nov 2026, refused every Claude run with "emitted a command_lifecycle
    // frame before binding"). The session is still checked when it is named.
    const isPreInitNewControlFrame = !streamIdentityBound
      && typeof type === "string" && type.length > 0
      && !["system", "rate_limit_event", "assistant", "user", "result", "stream_event"].includes(type)
    if (isPreInitRateLimit || isPreInitRequestingStatus || isPreInitHookFrame || isPreInitSystemFrame || isPreInitNewControlFrame) {
      const sessionId = readClaudeIdentityValue(event.session_id)
      if ((isPreInitHookFrame || isPreInitSystemFrame || isPreInitNewControlFrame) && event.session_id === undefined) return true
      if (sessionId !== expected.sessionId) {
        return failStreamIdentity({
          code: "claude_cli_session_id_mismatch",
          message: "Claude returned a session that did not match the server-owned continuity record.",
        })
      }
      return true
    }
    if (!streamIdentityBound && !isInit) {
      const frame = [type || "unknown", typeof event.subtype === "string" ? event.subtype : ""].filter(Boolean).join("/")
      return failStreamIdentity({
        code: "claude_cli_stream_identity_required",
        message: `Claude emitted a ${frame} frame before binding its native model and session.`,
      })
    }
    if (isInit) {
      const modelId = readClaudeIdentityValue(event.model)
      if (!claudeCliExecutedModelMatches(expected.modelId, modelId)) {
        return failStreamIdentity({
          code: "claude_cli_executed_model_mismatch",
          message: `Claude executed ${modelId || "an unknown model"} instead of ${expected.modelId}.`,
        })
      }
      const sessionId = readClaudeIdentityValue(event.session_id)
      if (sessionId !== expected.sessionId) {
        return failStreamIdentity({
          code: "claude_cli_session_id_mismatch",
          message: "Claude returned a session that did not match the server-owned continuity record.",
        })
      }
      streamIdentityBound = true
      options.onSessionBound?.({ sessionId, modelId })
      return true
    }
    if (event.session_id !== undefined && readClaudeIdentityValue(event.session_id) !== expected.sessionId) {
      return failStreamIdentity({
        code: "claude_cli_session_id_mismatch",
        message: "Claude returned a session that did not match the server-owned continuity record.",
      })
    }
    if (type === "assistant") {
      const message = isRecord(event.message) ? event.message : null
      const modelId = message
        ? readClaudeIdentityValue(message.model)
        : null
      if (
        modelId === "<synthetic>"
        && readClaudeIdentityValue(event.session_id) === expected.sessionId
      ) {
        // Claude Code emits this internal envelope for a structured quota
        // rejection, a terminal API error such as the loopback facade's typed
        // 503, and for its own housekeeping notices (compaction, resumed-session
        // banners). None of them is provider-authored output or an
        // executed-model identity: the owner's Sonnet 5 turn on 2026-09-03 was
        // refused with "Claude executed <synthetic> instead of claude-sonnet-5"
        // on a notice that was neither a rejection nor an API error.
        return false
      }
      if (!claudeCliExecutedModelMatches(expected.modelId, modelId)) {
        return failStreamIdentity({
          code: "claude_cli_executed_model_mismatch",
          message: `Claude executed ${modelId || "an unknown model"} instead of ${expected.modelId}.`,
        })
      }
      const sessionId = readClaudeIdentityValue(event.session_id)
      if (sessionId !== expected.sessionId) {
        return failStreamIdentity({
          code: "claude_cli_session_id_mismatch",
          message: "Claude returned a session that did not match the server-owned continuity record.",
        })
      }
    }
    if (type === "result") {
      const sessionId = readClaudeIdentityValue(event.session_id)
      if (sessionId !== expected.sessionId) {
        return failStreamIdentity({
          code: "claude_cli_session_id_mismatch",
          message: "Claude returned a session that did not match the server-owned continuity record.",
        })
      }
    }
    return true
  }

  function emitChildActivity(
    child: Omit<CodevalancheAgentChildActivity, "format" | "source" | "status">,
    status: CodevalancheAgentChildActivity["status"],
    extra: {
      detail?: string | null
      resultPreview?: string | null
    } = {},
  ) {
    const detail = extra.detail?.trim() || child.detail
    emit.stdout(formatCodevalancheAgentChildActivityEnvelope({
      source: "claude_cli",
      ...child,
      ...(detail ? { detail } : {}),
      ...(extra.resultPreview ? { resultPreview: extra.resultPreview } : {}),
      updatedAt: new Date(now()).toISOString(),
      status,
    }))
  }

  /** MANDATE 18.2: a child still open when the run ends is unconfirmed, never finished nor a ghost; a background agent its kept child still runs is still working, until its own task_notification (owner, 11 Oct 2026). */
  function terminalizeResidualNativeChildren(parent: "failed" | "ended") {
    const unconfirmedReason = `The parent run ${parent} before this subagent reported a result. Its outcome is not confirmed: it may have been interrupted mid-work.`
    for (const child of nativeChildren.values()) if (!nativeBackgroundChildIds.has(child.childId) || options.keepsBackgroundAgents?.() !== true) emitChildActivity(child, "failed", { resultPreview: unconfirmedReason })
    nativeChildren.clear()
    nativeBackgroundChildIds.clear()
  }

  function emitAgentPlan() {
    const candidate = { steps: planSteps, currentStepId: planCurrentStepId, activity: planActivity }
    if (codevalancheAgentPlansEqual(candidate, lastEmittedPlan)) return
    lastEmittedPlan = candidate
    emit.stdout(formatCodevalancheAgentPlanEnvelope({
      source: "claude_cli",
      planId: AGENT_PLAN_ID,
      steps: planSteps,
      currentStepId: planCurrentStepId,
      activity: planActivity,
      updatedAt: new Date(now()).toISOString(),
    }))
  }

  function observeNativeChildActivity(event: Record<string, unknown>, parentToolUseId: string | null) {
    const end = readClaudeTaskNotificationChildEnd(event)
    if (end) {
      // Defect 10: a foreground child's completion/failure stays with its
      // tool_result (which carries what it returned); a background child ends
      // here. `stopped` ends either, and corrects one that already reported.
      const live = nativeChildren.get(end.childId)
      const settled = settledNativeChildren.get(end.childId)
      if (live && (end.status === "stopped" || nativeBackgroundChildIds.has(end.childId))) {
        const { detail: _detail, ...ended } = live
        emitChildActivity(ended, end.status)
        nativeChildren.delete(end.childId)
        nativeBackgroundChildIds.delete(end.childId)
        settledNativeChildren.set(end.childId, { child: ended, status: end.status })
      } else if (!live && settled && end.status === "stopped" && settled.status !== "stopped") {
        emitChildActivity(settled.child, "stopped")
        settledNativeChildren.set(end.childId, { child: settled.child, status: "stopped" })
      }
      return
    }
    if (parentToolUseId !== null && !nativeChildren.has(parentToolUseId)) return
    if (!isRecord(event.message)) return
    if (event.type === "assistant") {
      const backgroundIds = readClaudeNativeBackgroundChildIds(event.message.content)
      for (const started of readClaudeNativeChildStarts(event, event.message.content)) {
        const child = { ...started, startedAt: new Date(now()).toISOString() }
        nativeChildren.set(child.childId, child)
        if (backgroundIds.has(child.childId)) nativeBackgroundChildIds.add(child.childId)
        emitChildActivity(child, "working")
      }
      const step = readClaudeNativeChildStep(event, event.message.content)
      const child = step ? nativeChildren.get(step.childId) : null
      if (step && child && child.detail !== step.detail) {
        const updated = { ...child, detail: step.detail }
        nativeChildren.set(child.childId, updated)
        emitChildActivity(updated, "working")
      }
    } else if (event.type === "user") {
      const results = readClaudeNativeChildResults(event.message.content)
      const asyncLaunched = isClaudeAsyncLaunchReceipt(event, results.length)
      for (const result of results) {
        const child = nativeChildren.get(result.childId)
        if (!child || child.parentChildId !== parentToolUseId) continue
        // A background launch receipt is not the child's result (defect 10).
        if (!result.failed && (asyncLaunched || nativeBackgroundChildIds.has(result.childId))) {
          nativeBackgroundChildIds.add(result.childId)
          continue
        }
        const { detail: _detail, ...completed } = child
        const status = result.failed ? "failed" : "finished"
        emitChildActivity(completed, status, { resultPreview: result.preview })
        nativeChildren.delete(result.childId)
        nativeBackgroundChildIds.delete(result.childId)
        settledNativeChildren.set(result.childId, { child: result.preview ? { ...completed, resultPreview: result.preview } : completed, status })
      }
    }
  }

  function handleTransportRetry(event: Record<string, unknown>, type: string): boolean {
    // RC-4: Claude Code retries a deterministic facade refusal ten times over
    // about three minutes and reports each attempt as `system/api_retry`. The
    // typed status was already in the journal; nothing carried it to the row a
    // user is looking at, which is why "Running desktop agent" was the only
    // thing visible for minutes. Emitted the moment the frame arrives.
    if (type === "system" && event.subtype === "api_retry") {
      const read = readClaudeCliTransportRetryFrame(event)
      // A retry frame IS the CLI saying it is trying again, even when it says
      // nothing else; the row needs a line for it. Only this frame gets one.
      const observed = read.reason ? read : { ...read, reason: CLAUDE_CLI_RETRY_FRAME_WITHOUT_DETAIL }
      const immediateAdmissionRefusal = observed.code === "slot_queue_full"
      emit.stdout(`${buildCodevalancheHarnessTransportErrorEnvelope({
        source: "claude_cli",
        // The frame exists BECAUSE Claude is about to try again, unless it
        // explicitly says otherwise (`willRetry: false` on a final attempt).
        retryable: !immediateAdmissionRefusal && event.willRetry !== false && event.will_retry !== false,
        attempt: observed.attempt,
        status: observed.status,
        code: observed.code,
        reason: redactSessionText(redactExternalAgentDiagnosticText(observed.reason)),
        // Q83: the budget and the wait the harness chose, and who is refusing.
        maxAttempts: observed.maxAttempts,
        retryDelayMs: observed.retryDelayMs,
        provider: options.providerLabel ?? null,
      })}\n`)
      // F-7: the ladder above is Claude Code's, not Codevalanche's, and it
      // ignores `x-should-retry: false` on an authentication refusal. A caller
      // that knows the endpoint is deterministic ends the run here, on the
      // FIRST such frame, instead of after ten attempts.
      if (!nonRetryableTransportReported && (
        immediateAdmissionRefusal || isPermanentClaudeCliTransportStatus(observed.status)
      )) {
        nonRetryableTransportReported = true
        options.onNonRetryableTransportError?.({
          status: observed.status,
          code: observed.code,
          reason: redactSessionText(redactExternalAgentDiagnosticText(observed.reason)),
        })
      }
      // W4-F1: every frame, classified or not. The caller on the local route
      // decides from the ENDPOINT what this frame could not say.
      options.onTransportRetryFrame?.({
        attempt: observed.attempt,
        status: observed.status,
        code: observed.code,
        reason: redactSessionText(redactExternalAgentDiagnosticText(observed.reason)),
      })
      return true
    }
    return false
  }

  function emitGenerationSpeed(usage: Record<string, unknown> | null) {
    const generationSpeed = buildCodevalancheHarnessGenerationSpeedEnvelope({
      source: "claude_cli",
      usage,
    })
    if (generationSpeed) emit.stdout(`${generationSpeed}\n`)
  }

  // Emission and callbacks can read this collector before a frame has finished.
  // The dispatcher shares the live cells instead of copying a turn snapshot.
  const handleEvent = createClaudeCliStreamEventHandler({
    get terminalResultObserved() { return terminalResultObserved },
    set terminalResultObserved(value) { terminalResultObserved = value },
    get streamIdentityBound() { return streamIdentityBound },
    get streamIdentityFailure() { return streamIdentityFailure },
    get restrictedToolFailure() { return restrictedToolFailure },
    set restrictedToolFailure(value) { restrictedToolFailure = value },
    get failure() { return failure },
    set failure(value) { failure = value },
    get failureInCliWords() { return failureInCliWords },
    set failureInCliWords(value) { failureInCliWords = value },
    get evidenceCount() { return evidenceCount },
    set evidenceCount(value) { evidenceCount = value },
    get backgroundHoldPending() { return backgroundHoldPending },
    set backgroundHoldPending(value) { backgroundHoldPending = value },
    get foregroundCommandWatch() { return foregroundCommandWatch },
    set foregroundCommandWatch(value) { foregroundCommandWatch = value },
    get planActivity() { return planActivity },
    set planActivity(value) { planActivity = value },
    get requestUsage() { return requestUsage },
    set requestUsage(value) { requestUsage = value },
    get requestContextTokens() { return requestContextTokens },
    set requestContextTokens(value) { requestContextTokens = value },
    get turnCompacted() { return turnCompacted },
    set turnCompacted(value) { turnCompacted = value },
    get cliVersion() { return cliVersion },
    set cliVersion(value) { cliVersion = value },
    get cliVersionConflict() { return cliVersionConflict },
    set cliVersionConflict(value) { cliVersionConflict = value },
    get messageId() { return messageId },
    set messageId(value) { messageId = value },
    get turnRequestCount() { return turnRequestCount },
    set turnRequestCount(value) { turnRequestCount = value },
    get firstTokenAtMs() { return firstTokenAtMs },
    set firstTokenAtMs(value) { firstTokenAtMs = value },
    get inFlightMessageIdAtLastSteer() { return inFlightMessageIdAtLastSteer },
    set inFlightMessageIdAtLastSteer(value) { inFlightMessageIdAtLastSteer = value },
    get turnCount() { return turnCount },
    set turnCount(value) { turnCount = value },
    get userQuestion() { return userQuestion },
    set userQuestion(value) { userQuestion = value },
    get planSteps() { return planSteps },
    set planSteps(value) { planSteps = value },
    get planCurrentStepId() { return planCurrentStepId },
    set planCurrentStepId(value) { planCurrentStepId = value },
    get activeTopLevelToolUseId() { return activeTopLevelToolUseId },
    set activeTopLevelToolUseId(value) { activeTopLevelToolUseId = value },
    get rateLimit() { return rateLimit },
    set rateLimit(value) { rateLimit = value },
    get rateLimitWindows() { return rateLimitWindows },
    set rateLimitWindows(value) { rateLimitWindows = value },
    get redirectInterruptExpected() { return redirectInterruptExpected },
    set redirectInterruptExpected(value) { redirectInterruptExpected = value },
    get sawSuccessfulTerminalResult() { return sawSuccessfulTerminalResult },
    set sawSuccessfulTerminalResult(value) { sawSuccessfulTerminalResult = value },
    get sessionIdConflict() { return sessionIdConflict },
    get retainedContextTokens() { return retainedContextTokens },
    set retainedContextTokens(value) { retainedContextTokens = value },
    get providerReportedContextWindowTokens() { return providerReportedContextWindowTokens },
    set providerReportedContextWindowTokens(value) { providerReportedContextWindowTokens = value },
    get usageTelemetry() { return usageTelemetry },
    set usageTelemetry(value) { usageTelemetry = value },
    get sessionId() { return sessionId },
    get firstByteAtMs() { return firstByteAtMs },
  }, {
    verifyStreamIdentity, nativeChildren, nativeChildSessions, options,
    redactSessionText, emit, observeNativeChildActivity, replayReceipts,
    nativeBackgroundTasks, inheritedBackgroundTasks, nativeBackgroundTaskDescriptions, recordTaskType,
    endNativeBackgroundTask, autoCompaction, emitAgentPlan, observeRequestUsage,
    observeSessionId, executedModelIdentity, reportFirstModelOutput, answer,
    queueAssistantDelta, now, steerPickups, formatTurnId,
    userQuestionRequests, terminalizeResidualNativeChildren, localEngine, nativeWindowRoute,
    windowRoute, sinceSpawn, handleTransportRetry, emitGenerationSpeed,
    taskEndStatuses: CLAUDE_CLI_TASK_END_STATUSES,
  })

  // One stdout line may carry more than one frame (claude-code#49640).
  function ingestLine(line: string) {
    const frames = parseJsonObjectsInLine(line)
    if (frames.length === 0) malformedOutputObserved = true
    for (const frame of frames) handleEvent(shadowValidation.observe(frame))
  }

  return {
    /** The caller spawned the child just now. Idempotent: the FIRST call wins. */
    markSpawned(atMs?: number) {
      if (spawnedAtMs === null) spawnedAtMs = typeof atMs === "number" ? atMs : now()
    },
    ingestStdout(chunk: string) {
      // Stamped on the first CHUNK: a partial chunk proves the child is alive.
      // Earlier text held no newline, so only the new chunk is searched (one
      // multi-megabyte line arrives in many pipe chunks).
      if (firstByteAtMs === null && chunk.length > 0) firstByteAtMs = now()
      // A line can span thousands of 3 KiB native chunks (an inlined image):
      // join its pieces once, at the line end, never rescan them per chunk.
      stdoutPending.push(chunk)
      if (!chunk.includes("\n")) return
      let stdoutBuffer = stdoutPending.join("")
      let newlineIndex = stdoutBuffer.indexOf("\n")
      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim()
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
        stdoutPending = [stdoutBuffer]
        if (line) ingestLine(line)
        newlineIndex = stdoutBuffer.indexOf("\n")
      }
    },
    ingestStderr(chunk: string) {
      if (terminalResultObserved) return
      const text = stderrTail.append(chunk)
      if (text.trim() && streamIdentityBound && !streamIdentityFailure) {
        emit.stderr(redactSessionText(text))
      }
    },
    finalize(finalizeOptions: { emitDone?: boolean; nativeExitCode?: number } = {}) {
      flushStderr()
      const trailing = stdoutPending.join("").trim()
      stdoutPending = []
      if (trailing) ingestLine(trailing)
      // Lot G — G2 (REL-03): nothing stays held once the stream has ended.
      flushAssistantDelta()
      if (assistantDeltaWindow) clearTimeout(assistantDeltaWindow)
      assistantDeltaWindow = null
      if (options.expectedIdentity && !streamIdentityBound && !streamIdentityFailure) {
        failStreamIdentity({
          code: "claude_cli_stream_identity_required",
          message: "Claude did not bind its native model and session before completing.",
        })
      }
      if (inputDrainedAfterMissingReplay && finalizeOptions.nativeExitCode === 0
        && sawSuccessfulTerminalResult && !failure && !streamIdentityFailure
        && streamIdentityBound && nativeBackgroundTasks.size === 0) {
        terminalResultObserved = true
      }
      if (
        finalizeOptions.emitDone !== false
        && sawSuccessfulTerminalResult
        && streamIdentityBound
        && !streamIdentityFailure
        && !emittedDone
      ) {
        emittedDone = true
        emitAssistantDelta("", true)
      }
    },
    publishDone() {
      if (!streamIdentityBound || streamIdentityFailure || emittedDone) return
      emittedDone = true
      emitAssistantDelta("", true)
    },
    noteInputDrainedAfterMissingReplay() { inputDrainedAfterMissingReplay = true },
    /** The run is about to interrupt its own turn to redirect it; the returned function withdraws that. */
    expectRedirectInterrupt() { redirectInterruptExpected = true; return () => { redirectInterruptExpected = false } },
    /** F1/F2/F9: every text block the model wrote in this run, in order, the open turn's included. */
    getAssistantMessage: () => answer.text(),
    getEvidenceCount: () => evidenceCount,
    getFailure: () => redactSessionText(failure || executedModelIdentity.failure() || "") || null,
    /** F3/F4: the failure is the CLI's own words from its error `result`, not Codevalanche's. */
    isFailureInCliWords: () => failureInCliWords && failure !== null,
    getRestrictedToolFailure: () => restrictedToolFailure,
    getContinuationFailure: () => continuationFailure,
    getStderrTail: () => { flushStderr(); return redactSessionText(stderrTail.text()) },
    getSessionId: () => sessionIdConflict ? null : sessionId,
    // F-10: how many `result` frames this session has produced. Claude Code has
    // no turn identifier of its own, so the steer record names the turn a
    // delivered message lands in: this count plus one, because the turn now in
    // flight is the next one to produce a result.
    getTurnCount: () => turnCount,
    getPendingBackgroundTaskCount: () => nativeBackgroundTasks.size,
    /** F3: the run took over a child that still runs these tasks from an earlier run. */
    inheritBackgroundTasks(tasks: readonly { id: string; description: string | null; taskType: string | null }[]) {
      for (const task of tasks) inheritedBackgroundTasks.set(task.id, { ...task })
    },
    /** F3 follow-up: a turn the CLI started by itself replays no user message; the next replay is a steer's. */
    noteHarnessTurn() { replayReceipts.noteHarnessTurn() },
    /** F3: everything still alive in the child, this turn's work and what it inherited. */
    getLiveBackgroundTasks: () => [
      ...[...nativeBackgroundTasks].map(id => ({ id, description: nativeBackgroundTaskDescriptions.get(id) ?? null, taskType: nativeBackgroundTaskTypes.get(id) ?? null })),
      ...inheritedBackgroundTasks.values(),
    ],
    /** W2-A04: the tasks behind that count, with the harness's own words. */
    getPendingBackgroundTasks: () => snapshotBackgroundTasks(),
    /**
     * W2-A04: true exactly while the run is parked on a background
     * notification that may never arrive. `runClaudeCliChild` times this.
     */
    isBackgroundHoldPending: () => backgroundHoldPending && nativeBackgroundTasks.size > 0,
    /**
     * BUGURI-LIVE #8: a pending subagent reports back on its own, so the hold
     * waits for it instead of releasing a live child at the bound.
     */
    hasPendingSubagentTasks: () => [...nativeBackgroundTasks].some(id =>
      ["local_agent", "local_workflow"].includes(nativeBackgroundTaskTypes.get(id) ?? "")),
    /**
     * W2-A04: the bounded wait expired. The MODEL's `end_turn` becomes the
     * run's terminal result and the outstanding work is recorded, so the run
     * can report "background work still active: N" rather than a silent
     * success or an invented failure. Returns null when there was nothing to
     * release, so a caller cannot fabricate one.
     */
    releaseBackgroundHold() {
      if (!backgroundHoldPending || nativeBackgroundTasks.size === 0) return null
      if (!sawSuccessfulTerminalResult || terminalResultObserved) return null
      backgroundHoldPending = false
      backgroundHoldRelease = {
        taskCount: nativeBackgroundTasks.size,
        tasks: snapshotBackgroundTasks(),
      }
      // Defect 10: a background subagent still owed its task_notification
      // would otherwise stay "working" forever once the run is terminal.
      terminalizeResidualNativeChildren("ended")
      terminalResultObserved = true
      return backgroundHoldRelease
    },
    getBackgroundHoldRelease: () => backgroundHoldRelease,
    getForegroundCommandWatch: () => foregroundCommandWatch,
    /**
     * F-12: the identity of the turn currently IN FLIGHT.
     *
     * Claude Code has no turn id of its own, so this is the finest identity the
     * wire offers, and it is checkable: the `result` frame that closes this
     * turn increments the same counter to the same value.
     */
    getActiveTurnId: () => formatTurnId(turnCount + 1),
    /**
     * Writes the answer text still held by the delta window. A steer record the
     * provider writes itself (delivered, picked up) goes into the stream AFTER
     * the text that preceded it, so the Studio never reads a message's first
     * words as written after a steer the model had not yet seen.
     */
    flushHeldAssistantText: () => flushAssistantDelta(),
    /**
     * F-12: a steer just reached this session's stdin.
     *
     * Recorded against the in-flight turn and the model-output count as of the
     * write, which is what makes "the turn answered AFTER the message arrived"
     * a fact rather than a hope.
     */
    noteSteerDelivered(steerMessageId: string, text?: string, uuid?: string | null) {
      inFlightMessageIdAtLastSteer = messageId
      backgroundHoldPending = false // #76: a message the harness took is work again; the hold must not release before its reply
      if (options.replayUserMessages) {
        if (typeof text === "string") replayReceipts.noteDelivered(steerMessageId, text, uuid ?? null)
      } else {
        steerPickups.noteDelivered({ messageId: steerMessageId, turnId: formatTurnId(turnCount + 1) })
      }
    },
    getCliVersion: () => cliVersionConflict ? null : cliVersion,
    getExecutedModelId: () => executedModelIdentity.modelId(),
    getStreamIdentityFailure: () => streamIdentityFailure,
    getUsageTelemetry: () => usageTelemetry,
    getContextWindowEvidence: () => retainedContextTokens === null
      ? null
      : {
          activeContextTokens: retainedContextTokens,
          effectiveWindowTokens: providerReportedContextWindowTokens,
          ...(gatewayWindowRoute && providerReportedContextWindowTokens !== null ? { effectiveWindowSource: "harness_default" as const } : {}), ...autoCompaction.reportedThreshold(),
        },
    getRateLimit: () => rateLimit ? Object.freeze({ ...rateLimit }) : null,
    getUserQuestion: () => userQuestion ? structuredClone(userQuestion) : null,
    hasTerminalResult: () => terminalResultObserved && sawSuccessfulTerminalResult,
    // F-6: ANY terminal result — successful or failed. `hasTerminalResult`
    // stays success-only because the quota door and the
    // "exited without a successful terminal result" check both mean success;
    // the run's SETTLEMENT must not, or a failed turn never ends.
    hasTerminalOutcome: () => terminalResultObserved,
    hasMalformedOutput: () => malformedOutputObserved,
    /** S2 shadow validation: per frame type, how many handled frames the stream-json validator disagreed with. */
    getProviderShadowValidationFailures: () => shadowValidation.failures(),
  }
}

// #63: a STANDALONE id only. A UUID that is a segment of a path or a file name
// (`uploads/<uuid>.png`, `C:\x\<uuid>\a.ts`) belongs to that path: scrubbing it
// recorded files the run wrote under paths that do not exist. The run's own
// session id is still scrubbed wherever it appears (`knownSessionIds`).
export type ClaudeCliStreamCollector = ReturnType<typeof createClaudeCliStreamCollector>

/**
 * F-7: can this HTTP status change on its own?
 *
 * The same law the engine's own gate applies: a 4xx describes the request, the
 * credential or the named model, so repeating it byte for byte gets the same
 * answer. The exceptions are the 4xx that describe a moment rather than a
 * request — 408 (timeout), 409 (conflict), 425 (too early) and 429 (rate
 * limit) — which genuinely do change, and are therefore left to the harness's
 * own ladder. A missing status is never permanent: an unknown condition is not
 * a proven one.
 */
export function isPermanentClaudeCliTransportStatus(status: number | null | undefined): boolean {
  if (typeof status !== "number" || !Number.isSafeInteger(status)) return false
  if (status === 408 || status === 409 || status === 425 || status === 429) return false
  return status >= 400 && status < 500
}

// `readClaudeUsageTokenCount` lived here and is deleted: a first-key-wins reader
// over a list of candidate usage field names, with no caller anywhere in lib/ or
// tests/. That shape is also the one the capability kernel exists to replace —
// a family reading its own usage by guessing at spellings — so keeping it around
// as a convenience would have left a second, unpinned way to do the thing the
// kernel now does through one door.
