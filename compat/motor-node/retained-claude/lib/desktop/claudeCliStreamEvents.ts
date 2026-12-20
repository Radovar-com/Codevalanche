import type {
  ClaudeCliRateLimit,
  ClaudeCliUsageTelemetry,
  ClaudeCliStreamIdentityFailure,
} from "./claudeCliStreamUsageProjection.ts"
import {
  normalizeClaudeRateLimit,
  parseClaudeRateLimitWindows,
  readClaudeCliUsageCredentialFingerprint,
  readClaudeCliRetainedContextTokens,
  readClaudeCliReportedModelLimits,
} from "./claudeCliStreamUsageProjection.ts"
import {
  recordCodevalancheLearnedModelWindow,
} from "../../../../../lib/desktop/codevalancheDesktopLearnedModelWindowStore.ts"
import type { resolveClaudeCliPreReportModelWindow } from "./claudeCliPreReportModelWindow.ts"
import type { createClaudeCliAutoCompactionWatch } from "./claudeCliAutoCompaction.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"
import {
  buildCodevalancheHarnessPermissionModeEnvelope,
  reportsCodevalancheHarnessPermissionMode,
} from "../../../../../lib/agent/codevalancheHarnessPermissionModeReport.ts"
import { getEnvironment } from "../../../../../lib/config/environment.ts"
import { redactExternalAgentText } from "../../../../../lib/agent/codevalancheAgentExternalAgentRun.ts"
import { redactExternalAgentDiagnosticText } from "../../../../../lib/agent/codevalancheAgentExternalAgentRunHelpers.ts"
import { redactSecretLikeStructure } from "../../../../../lib/agent/codevalancheSecretLikeRedaction.ts"
import { parseCodevalancheProviderReportedUsage } from "../../../../../lib/ai/codevalancheProviderCapabilityRegistry.ts"
import type { CodevalancheAgentChildActivity } from "../../../../../lib/agent/codevalancheAgentChildActivityEnvelope.ts"
import type {
  CodevalancheAgentPlanActivity,
  CodevalancheAgentPlanStep,
} from "../../../../../lib/agent/codevalancheAgentPlanEnvelope.ts"
import {
  buildCodevalancheHarnessTransportErrorEnvelope,
  type createCodevalancheSteerPickupTracker,
  readCodevalancheEngineUsageExtension,
} from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import type { CodevalancheAgentRunOwnerStreamEmitter } from "../../../../../lib/agent/codevalancheAgentRunOwner.ts"
import type { CodevalancheAgentUserQuestion } from "../../../../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { createClaudeCliExecutedModelIdentity } from "../../../../../lib/desktop/claudeCliInvocationIdentity.ts"
import { traceClaudeCliToolFrames } from "./claudeCliToolTrace.ts"
import { CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID } from "./codevalancheDesktopClaudeCliAuth.ts"
import {
  writeCodevalancheDesktopProviderUsage,
  type CodevalancheDesktopProviderUsageWindow,
} from "../../../../../lib/desktop/codevalancheDesktopUsageStore.ts"
import { isRecord } from "./claudeCliRunHelperUtils.ts"
import { isClaudeCliRunOwnControlAnswer } from "./claudeCliLiveControl.ts"
import {
  isClaudeCliApiErrorResult,
  readClaudeCliFailureDetail,
  readClaudeCliTransportRetryFrame,
} from "./claudeCliFailureReport.ts"
import { type createClaudeCliTurnAnswer, readClaudeAssistantFrameText } from "./claudeCliTurnAnswer.ts"
import type { ClaudeCliStreamCollectorOptions } from "./claudeCliStreamCollectorOptions.ts"
import {
  readClaudeAskUserQuestions,
  combineClaudeAskUserQuestions,
  readBoundedClaudeChildText,
} from "./claudeCliAskUserQuestion.ts"
import {
  readClaudeIdentityValue,
  normalizeClaudeCliInitVersion,
  withClaudeSessionFingerprint,
  CLAUDE_EVIDENCE_FIELD_MASKS,
  summarizeClaudeToolUses,
  readClaudeBackgroundTaskId,
  readClaudeEventParentToolUseId,
  readClaudeTodoWritePlan,
  readClaudeTopLevelToolActivityStart,
} from "./claudeCliStreamEventReaders.ts"
import type { createClaudeCliSteerReplayReceipts } from "./claudeCliSteerReplayReceipts.ts"

const CLAUDE_PROVIDER_EVIDENCE_POLICY = { policy: "provider", keyRule: true } as const

type ClaudeCliStreamEventState = {
  terminalResultObserved: boolean
  readonly streamIdentityBound: boolean
  readonly streamIdentityFailure: ClaudeCliStreamIdentityFailure | null
  restrictedToolFailure: string | null
  failure: string | null
  failureInCliWords: boolean
  evidenceCount: number
  backgroundHoldPending: boolean
  foregroundCommandWatch: { taskId: string; description: string | null } | null
  planActivity: CodevalancheAgentPlanActivity | null
  requestUsage: Record<string, unknown> | null
  requestContextTokens: number | null
  turnCompacted: boolean
  cliVersion: string | null
  cliVersionConflict: boolean
  messageId: string
  turnRequestCount: number
  firstTokenAtMs: number | null
  inFlightMessageIdAtLastSteer: string | null
  turnCount: number
  userQuestion: { requestId: string; questions: CodevalancheAgentUserQuestion[] } | null
  planSteps: CodevalancheAgentPlanStep[]
  planCurrentStepId: string | null
  activeTopLevelToolUseId: string | null
  rateLimit: ClaudeCliRateLimit | null
  rateLimitWindows: CodevalancheDesktopProviderUsageWindow[] | null
  redirectInterruptExpected: boolean
  sawSuccessfulTerminalResult: boolean
  readonly sessionIdConflict: boolean
  retainedContextTokens: number | null
  providerReportedContextWindowTokens: number | null
  usageTelemetry: ClaudeCliUsageTelemetry | null
  readonly sessionId: string | null
  readonly firstByteAtMs: number | null
}

type ClaudeCliStreamEventActions = {
  verifyStreamIdentity: (event: Record<string, unknown>) => boolean
  nativeChildren: ReadonlyMap<string, Omit<CodevalancheAgentChildActivity, "format" | "source" | "status">>
  nativeChildSessions: Map<string, string>
  options: ClaudeCliStreamCollectorOptions
  redactSessionText: (value: string) => string
  emit: CodevalancheAgentRunOwnerStreamEmitter
  observeNativeChildActivity: (event: Record<string, unknown>, parentToolUseId: string | null) => void
  replayReceipts: ReturnType<typeof createClaudeCliSteerReplayReceipts>
  nativeBackgroundTasks: Set<string>
  inheritedBackgroundTasks: Map<string, { id: string; description: string | null; taskType: string | null }>
  nativeBackgroundTaskDescriptions: Map<string, string>
  recordTaskType: (id: string, value: unknown) => void
  endNativeBackgroundTask: (id: string) => void
  autoCompaction: ReturnType<typeof createClaudeCliAutoCompactionWatch>
  emitAgentPlan: () => void
  observeRequestUsage: (usage: unknown) => void
  observeSessionId: (value: unknown) => void
  executedModelIdentity: ReturnType<typeof createClaudeCliExecutedModelIdentity>
  reportFirstModelOutput: NonNullable<ClaudeCliStreamCollectorOptions["onFirstModelOutput"]>
  answer: ReturnType<typeof createClaudeCliTurnAnswer>
  queueAssistantDelta: (text: string) => void
  now: () => number
  steerPickups: ReturnType<typeof createCodevalancheSteerPickupTracker>
  formatTurnId: (ordinal: number) => string
  userQuestionRequests: Array<{ requestId: string; questions: CodevalancheAgentUserQuestion[] }>
  terminalizeResidualNativeChildren: (parent: "failed" | "ended") => void
  localEngine: NonNullable<ClaudeCliStreamCollectorOptions["localEngine"]> | null
  nativeWindowRoute: ReturnType<typeof resolveClaudeCliPreReportModelWindow>["nativeWindowRoute"]
  windowRoute: NonNullable<ClaudeCliStreamCollectorOptions["modelWindowRoute"]> | null
  sinceSpawn: (at: number | null) => number | null
  handleTransportRetry: (event: Record<string, unknown>, type: string) => boolean
  emitGenerationSpeed: (usage: Record<string, unknown> | null) => void
  taskEndStatuses: ReadonlySet<string>
}

/** Dispatches one parsed provider frame against the collector’s live turn state. */
export function createClaudeCliStreamEventHandler(state: ClaudeCliStreamEventState, {
  verifyStreamIdentity, nativeChildren, nativeChildSessions, options,
  redactSessionText, emit, observeNativeChildActivity, replayReceipts,
  nativeBackgroundTasks, inheritedBackgroundTasks, nativeBackgroundTaskDescriptions, recordTaskType,
  endNativeBackgroundTask, autoCompaction, emitAgentPlan, observeRequestUsage,
  observeSessionId, executedModelIdentity, reportFirstModelOutput, answer,
  queueAssistantDelta, now, steerPickups, formatTurnId,
  userQuestionRequests, terminalizeResidualNativeChildren, localEngine, nativeWindowRoute,
  windowRoute, sinceSpawn, handleTransportRetry, emitGenerationSpeed,
  taskEndStatuses,
}: ClaudeCliStreamEventActions) {
  return function handleEvent(event: Record<string, unknown>) {
    if (isClaudeCliRunOwnControlAnswer(event) || state.terminalResultObserved) return // the answers to the run's own initialize (account, commands) and live settings (14 Oct) are not the stream's
    const parentToolUseId = readClaudeEventParentToolUseId(event)
    if (parentToolUseId === undefined) return
    if (parentToolUseId === null) {
      if (!verifyStreamIdentity(event)) return
    } else {
      if (!state.streamIdentityBound || state.streamIdentityFailure || !nativeChildren.has(parentToolUseId)) return
      const childSession = readClaudeIdentityValue(event.session_id)
      if (!childSession) return
      const bound = nativeChildSessions.get(parentToolUseId)
      if (bound && bound !== childSession) return
      nativeChildSessions.set(parentToolUseId, childSession)
    }
    if (options.traceTool) traceClaudeCliToolFrames(event, parentToolUseId, options.traceTool) // #166: a subagent's frames are counted
    if (options.requireEmptyToolInventory) {
      const type = typeof event.type === "string" ? event.type : ""
      const subtype = typeof event.subtype === "string" ? event.subtype : ""
      const inner = isRecord(event.event) ? event.event : null
      const block = inner && isRecord(inner.content_block) ? inner.content_block : null
      const assistant = isRecord(event.message) ? event.message : null
      const toolContent = Array.isArray(assistant?.content)
        && assistant.content.some((item) => isRecord(item) && item.type === "tool_use")
      const init = type === "system" && subtype === "init"
      const invalidInventory = init && (!Array.isArray(event.tools) || event.tools.length !== 0
        || !Array.isArray(event.mcp_servers) || event.mcp_servers.length !== 0)
      const toolAttempt = toolContent || (type === "stream_event" && inner?.type === "content_block_start" && block?.type === "tool_use")
        || type === "tool_use" || type === "permission_request" || type === "approval_request"
        || /^(?:permission|approval|hook)_/u.test(subtype)
      if (!state.restrictedToolFailure && (invalidInventory || toolAttempt)) {
        state.restrictedToolFailure = invalidInventory
          ? "claude_cli_voice_tool_inventory_not_empty_or_missing"
          : "claude_cli_voice_tool_use_or_approval_attempt"
        state.failure = state.restrictedToolFailure
        state.failureInCliWords = false
        options.onRestrictedToolViolation?.()
      }
      if (state.restrictedToolFailure) return
    }
    // Lot G — G2 (REL-03): a per-token frame is not copied into evidence. No
    // reader parses it, and the complete `assistant` frame that follows is.
    // Nor is a `system`/`thinking_tokens` tick (a running estimate while the
    // model thinks): about half of the journal's lines, and no reader needs it.
    if (!(event.type === "stream_event" && isRecord(event.event) && event.event.type === "content_block_delta")
      && !(event.type === "system" && event.subtype === "thinking_tokens")) {
      let evidenceEvent = event
      if (event.type === "error" || event.type === "result" && event.is_error === true || event.type === "system" && event.subtype === "api_retry") {
        evidenceEvent = { ...event }
        for (const key of ["error", "errors", "message", "reason", "result", "code"]) {
          if (key in event) evidenceEvent[key] = redactSecretLikeStructure(event[key], "diagnostic-fields")
        }
      }
      const redactedEvent = redactSecretLikeStructure(evidenceEvent, CLAUDE_PROVIDER_EVIDENCE_POLICY, CLAUDE_EVIDENCE_FIELD_MASKS)
      const rawLine = redactSessionText(JSON.stringify(parentToolUseId === null ? withClaudeSessionFingerprint(event, redactedEvent) : redactedEvent))
      emit.evidence({ kind: "stream_json", content: rawLine })
      state.evidenceCount += 1
    }
    const type = typeof event.type === "string" ? event.type : ""
    observeNativeChildActivity(event, parentToolUseId)
    // Nested output has its own model/session and terminal boundary. It may
    // update its child row, never the parent answer, identity, plan or result.
    if (parentToolUseId !== null) return

    // W2-A04: the hold ends when the harness starts WORKING again, which is an
    // inference frame or a new session header — never mere bookkeeping.
    //
    // DEFECT THIS PREVENTS, seen live on the dev server at this SHA
    // (run_1_3606bb10, 2026-09-14 05:17:21Z): "any frame clears the hold"
    // looked right and was wrong, because Claude Code emits a
    // `system/task_summary` immediately after every `result`, in the SAME
    // stdout chunk. The hold was cleared 80 ms after it was set, before
    // `armBackgroundHoldDeadline` ever looked at it, and the run hung exactly
    // as it did in D19 — end_turn at 05:17:21, still "Receiving response"
    // minutes later.
    if (type === "assistant" || type === "user" || type === "stream_event"
      || (type === "system" && event.subtype === "init")) {
      state.backgroundHoldPending = false
      options.onHarnessWorking?.()
    }
    // C4: before the result is decided on, so a steer it answered is no longer owed.
    if (options.replayUserMessages && (type === "assistant" || type === "stream_event" || type === "result" || type === "system")) replayReceipts.observeAnsweredUuids(event)

    if (type === "system") {
      if (event.subtype === "background_tasks_changed" && Array.isArray(event.tasks)) {
        const ids = event.tasks.map(task => isRecord(task) ? readClaudeBackgroundTaskId(task.task_id) : null)
        if (ids.every((id): id is string => id !== null)) {
          nativeBackgroundTasks.clear()
          for (const id of [...inheritedBackgroundTasks.keys()]) if (!ids.includes(id)) inheritedBackgroundTasks.delete(id)
          for (const id of ids) if (!inheritedBackgroundTasks.has(id)) nativeBackgroundTasks.add(id)
          for (const task of event.tasks) {
            if (!isRecord(task)) continue
            const id = readClaudeBackgroundTaskId(task.task_id)
            if (id && typeof task.description === "string" && task.description.trim()) {
              nativeBackgroundTaskDescriptions.set(id, task.description.trim())
            }
            if (id) recordTaskType(id, task.task_type)
          }
        }
      } else if (event.subtype === "task_started") {
        const id = readClaudeBackgroundTaskId(event.task_id)
        const description = typeof event.description === "string" && event.description.trim()
          ? event.description.trim()
          : null
        if (id && description) nativeBackgroundTaskDescriptions.set(id, description)
        if (id) recordTaskType(id, event.task_type)
        if (id && event.is_backgrounded === true) nativeBackgroundTasks.add(id)
        // W2-A04: `is_backgrounded: false` is the case that blocks the turn.
        // BUGURI-LIVE #2: only for a shell command. A foreground subagent is
        // the model's own delegated work, not "a command holding the turn".
        if (id && event.is_backgrounded === false && event.task_type === "local_bash") {
          state.foregroundCommandWatch = { taskId: id, description }
        }
      } else if (event.subtype === "task_updated" && isRecord(event.patch)) {
        const id = readClaudeBackgroundTaskId(event.task_id)
        // The CLI's own promotion at the Bash timeout: the command stops being
        // a foreground blocker and becomes a background task instead. A patch
        // that ends the task (`killed`, `completed`, ...) ends it everywhere:
        // live register #24, a background subagent killed by a patch alone
        // stayed pending and held the run "Working" until Stop.
        if (id && taskEndStatuses.has(String(event.patch.status))) endNativeBackgroundTask(id)
        else if (id && state.foregroundCommandWatch?.taskId === id && event.patch.is_backgrounded === true) state.foregroundCommandWatch = null
      } else if (event.subtype === "task_notification" && taskEndStatuses.has(String(event.status))) {
        const id = readClaudeBackgroundTaskId(event.task_id)
        if (id) endNativeBackgroundTask(id)
      } else if (event.subtype === "status" || event.subtype === "compact_boundary") { // #141: said while Claude Code compacts; the context it left is the reading at once
        const frame = autoCompaction.observe(event)
        if (frame.compacting || (frame.compacting === false && state.planActivity?.kind === "compact")) { state.planActivity = frame.compacting ? { kind: "compact" } : null; emitAgentPlan() }
        if (event.subtype === "compact_boundary") { state.requestUsage = null; state.requestContextTokens = null; state.turnCompacted = true; if (frame.compactedToTokens) observeRequestUsage({ input_tokens: frame.compactedToTokens }) }
      }
    }

    if (type === "system" && event.subtype === "init") {
      observeSessionId(event.session_id)
      const observedCliVersion = normalizeClaudeCliInitVersion(event.claude_code_version)
      if (observedCliVersion) {
        if (state.cliVersion && state.cliVersion !== observedCliVersion) state.cliVersionConflict = true
        else state.cliVersion = observedCliVersion
      }
      executedModelIdentity.record(event.model)
      if (options.onInitMcpServers && Array.isArray(event.mcp_servers)) {
        // A reporter: it may never take the run down with it.
        try { options.onInitMcpServers(event.mcp_servers) } catch { reportLegacyClaudeFailure("mcp-servers-reporter") }
      }
      if (reportsCodevalancheHarnessPermissionMode(options.launchPermissionMode) && typeof event.permissionMode === "string") { const line = buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "claude-code", modeId: event.permissionMode }); if (line) emit.stdout(line) }
      if (options.onInitSlashCommands && Array.isArray(event.slash_commands)) {
        try { options.onInitSlashCommands(event.slash_commands) } catch { reportLegacyClaudeFailure("slash-commands-reporter") }
      }
      return
    }

    if (type === "stream_event" && isRecord(event.event)) {
      const inner = event.event
      if (inner.type === "content_block_delta" && isRecord(inner.delta)) {
        const delta = inner.delta
        reportFirstModelOutput(delta.type === "thinking_delta" || delta.type === "signature_delta" ? "thinking_delta"
          : delta.type === "input_json_delta" ? "tool_input_delta" : "text_delta")
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          answer.streamed(state.messageId, delta.text) // F1
          queueAssistantDelta(delta.text) // Lot G — G2 (REL-03)
        }
      }
      if (inner.type === "message_start" && isRecord(inner.message)) {
        if (typeof inner.message.id === "string") state.messageId = inner.message.id
        state.turnRequestCount += 1
        state.requestUsage = null
        observeRequestUsage(inner.message.usage)
      }
      if (inner.type === "message_delta") observeRequestUsage(inner.usage)
      return
    }

    if (type === "assistant" && isRecord(event.message)) {
      const message = event.message
      // The first DECODED assistant message — the point a user would first see
      // something. Distinct from first byte, which may be a session header.
      if (state.firstTokenAtMs === null) state.firstTokenAtMs = now()
      reportFirstModelOutput("assistant_message")
      // F-12: a model output on THIS turn is the earliest proof that a steer
      // delivered before it was part of an inference. A NESTED message belongs
      // to a spawned child, not to the turn's own reasoning, so counting it
      // would let a subagent's chatter vouch for a pickup the main turn never
      // made.
      if (
        options.onSteerPickedUp
        && !options.replayUserMessages
        && !(typeof event.message.id === "string" && event.message.id === state.inFlightMessageIdAtLastSteer)
        && (event.parent_tool_use_id === null || event.parent_tool_use_id === undefined)
      ) {
        for (const pickup of steerPickups.noteModelOutput({ turnId: formatTurnId(state.turnCount + 1) })) {
          options.onSteerPickedUp(pickup)
        }
      }
      if (typeof message.id === "string") state.messageId = message.id
      executedModelIdentity.record(message.model)
      // F1: the CLI's complete copy of the message's text, and the words of it
      // that never streamed, shown live too. A `<synthetic>` notice (an API
      // error, a usage limit) is the failure's, never the answer's.
      const framedText = message.model === "<synthetic>" ? "" : readClaudeAssistantFrameText(message.content)
      const unstreamed = framedText ? answer.framed(state.messageId, framedText) : ""
      if (unstreamed) queueAssistantDelta(unstreamed)
      for (const observedQuestion of readClaudeAskUserQuestions(message.content)) {
        const known = userQuestionRequests.findIndex((request) => request.requestId === observedQuestion.requestId)
        if (known >= 0) userQuestionRequests[known] = observedQuestion
        else userQuestionRequests.push(observedQuestion)
        state.userQuestion = combineClaudeAskUserQuestions(userQuestionRequests)
      }
      for (const summary of summarizeClaudeToolUses(message.content)) {
        emit.evidence({ kind: "summary", content: redactExternalAgentText(summary) })
        state.evidenceCount += 1
      }
      // codevalanche.agent_plan.v1: a TodoWrite call replaces the whole
      // declared plan (Claude Code resends the full list on every update), so
      // the current-step id is re-derived from it rather than carried over.
      const todoPlan = readClaudeTodoWritePlan(message.content)
      if (todoPlan) {
        state.planSteps = todoPlan
        state.planCurrentStepId = todoPlan.find((step) => step.state === "in_progress")?.id ?? null
        emitAgentPlan()
      }
      // The current top-level tool's target, for the one line under the plan
      // (or in place of it, before any TodoWrite call has happened at all).
      const topLevelActivity = readClaudeTopLevelToolActivityStart(event, message.content)
      if (topLevelActivity) {
        state.activeTopLevelToolUseId = topLevelActivity.id
        state.planActivity = topLevelActivity.activity
        emitAgentPlan()
      }
      return
    }

    if (type === "user" && isRecord(event.message)) {
      if (options.replayUserMessages && event.isReplay === true
        && (event.parent_tool_use_id === null || event.parent_tool_use_id === undefined)) {
        replayReceipts.observeReplay(event, event.message)
      }
      // The top-level tool that owned the current activity line just
      // returned. Clearing it stops a finished tool call from advertising an
      // activity that is over, which reads as a stall — same reasoning as the
      // native child row above.
      if (state.activeTopLevelToolUseId && Array.isArray(event.message.content)) {
        for (const block of event.message.content) {
          if (
            isRecord(block)
            && block.type === "tool_result"
            && readBoundedClaudeChildText(block.tool_use_id, 200) === state.activeTopLevelToolUseId
          ) {
            state.planActivity = null
            emitAgentPlan()
            break
          }
        }
      }
      return
    }

    if (handleTransportRetry(event, type)) return

    if (type === "rate_limit_event" && isRecord(event.rate_limit_info)) {
      state.rateLimit = normalizeClaudeRateLimit(event.rate_limit_info)
      const windows = parseClaudeRateLimitWindows(event.rate_limit_info)
      if (windows.length > 0) state.rateLimitWindows = windows
      emit.evidence({
        kind: "artifact",
        content: JSON.stringify(redactSecretLikeStructure({
          format: "codevalanche.claude_cli.rate_limit.v1",
          ...state.rateLimit,
        }, CLAUDE_PROVIDER_EVIDENCE_POLICY)),
      })
      state.evidenceCount += 1
      return
    }

    if (type === "result") {
      // F-6: an error result ENDS the run. `onTurnResult` is not consulted —
      // a failed turn is never continued — but the child must still be told,
      // or it keeps reading stream-json stdin and never exits.
      // Stop and redirect (claudeCliLiveInputRegistry.ts): the turn its own interrupt aborted is no failure; any result ends the wait.
      const redirected = state.redirectInterruptExpected && event.is_error === true && (event.subtype === "error_during_execution" || /^aborted_/u.test(String(event.terminal_reason ?? "")))
      const failed = event.is_error === true && !redirected
      state.redirectInterruptExpected = false
      if (failed) options.onTerminalFailure?.()
      const turnVerdict = failed ? "finish" : (options.onTurnResult?.({
        pendingBackgroundTaskCount: nativeBackgroundTasks.size,
        queuedTurnCount: typeof event.queued_turn_count === "number" && Number.isSafeInteger(event.queued_turn_count)
          && event.queued_turn_count > 0 ? event.queued_turn_count : 0,
        originKind: isRecord(event.origin) && typeof event.origin.kind === "string" ? event.origin.kind : null,
      }) ?? "finish")
      if (turnVerdict === "finish") {
        // MANDATE 18.2: the parent ending is NOT the child's completion
        // evidence. Emitting `finished` here presented delegated work that
        // never returned anything as done — and, once `terminalResultObserved`
        // is set below, no later frame can correct it. A residual child
        // terminalizes (no permanently-working ghost) with the outcome the
        // stream actually supports: unconfirmed. That is `failed` carrying the
        // reason in words, never a fabricated completion — and never
        // `stopped`, which is only ever the CLI's own word (defect 10).
        terminalizeResidualNativeChildren(failed ? "failed" : "ended")
      }
      // W2-A04: the turn is over as far as the MODEL is concerned, and the
      // only thing keeping the run open is native background work. That wait
      // is bounded by `runClaudeCliChild`; this flag is what it times.
      state.backgroundHoldPending = turnVerdict === "continue"
        && !failed
        && nativeBackgroundTasks.size > 0
      const housekeepingResult = isRecord(event.origin) && event.origin.kind === "task-notification" && event.num_turns === 0
      if (!options.replayUserMessages || !housekeepingResult) {
        state.turnCount += 1
        // A zero-turn housekeeping result cannot advance a native user turn.
        steerPickups.noteTurnEnded()
        state.inFlightMessageIdAtLastSteer = null
      }
      state.terminalResultObserved = turnVerdict === "finish"
      state.sawSuccessfulTerminalResult = !failed
      const turnResult = event.structured_output !== undefined
        ? JSON.stringify(event.structured_output)
        : typeof event.result === "string" ? event.result : null
      // F1: the turn's answer is what it wrote; its `result` only checks it.
      // A FAILED turn's `result` is the CLI's error: the failure (F2/F3).
      answer.closeTurn(failed || housekeepingResult ? null : turnResult)
      observeSessionId(event.session_id)
      const failureDetail = failed ? readClaudeCliFailureDetail(event) : null
      if (failureDetail && !state.sessionIdConflict) {
        state.failure = redactSessionText(redactExternalAgentDiagnosticText(failureDetail.text))
        state.failureInCliWords = failureDetail.inCliWords
      }
      const usage = isRecord(event.usage) ? event.usage : null
      // RC-5: `codevalanche-engine-control` publishes the two MEASURED
      // generation numbers as a `usage.codevalanche` extension. A partial
      // extension yields nothing: half a measurement is not a slow one.
      emitGenerationSpeed(usage)
      // RC-4, terminal half: an error the engine marked non-retryable reaches
      // Claude as a single terminal failure. Surfacing it here means the row
      // shows the real reason at the moment the run ends, with the same shape
      // the retry frames used.
      //
      // F4 (lot fidelitate, 9 Oct 2026): only for a turn whose API request
      // failed, and only in the CLI's own words. Every error result used to
      // publish one, so a turn that hit its turn or budget limit
      // (`error_max_turns`, `error_max_budget_usd`) or failed inside the CLI
      // (`error_during_execution`, which carries only `errors[]`) showed "The
      // harness reported a transport error with no detail." -- a transport
      // error nobody had, in words the CLI never wrote.
      const reading = failureDetail ? readClaudeCliTransportRetryFrame(event) : null
      const terminal = reading && isClaudeCliApiErrorResult(event, reading) ? reading : null
      const terminalReason = terminal ? terminal.reason || (failureDetail?.inCliWords ? failureDetail.text : "") : ""
      if (terminal && terminalReason) {
        emit.stdout(`${buildCodevalancheHarnessTransportErrorEnvelope({
          source: "claude_cli",
          retryable: false,
          attempt: terminal.attempt,
          status: terminal.status,
          code: terminal.code,
          reason: redactSessionText(redactExternalAgentDiagnosticText(terminalReason)),
          provider: options.providerLabel ?? null,
        })}\n`)
      }
      // TOKEN COUNTS go through the kernel door — the ONE parser contract the
      // capability kernel owns for this family (`claudeCliCapabilitySpi.ts`).
      // The door fails closed: a contradictory payload (negative count,
      // non-object usage) parses to absent/parser-error and a usage with no
      // billable token field is downgraded to absent, so nothing here can
      // manufacture a plausible number the wire never reported. Event-level
      // telemetry (cost, timings, turns) is NOT usage and stays event-sourced.
      const doorUsage = parseCodevalancheProviderReportedUsage(
        CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
        {
          modelId: executedModelIdentity.modelId() ?? CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
          payload: event,
        },
      )
      const reportedUsage = doorUsage.status === "reported" ? doorUsage.usage : null
      // Retained-context evidence for the meter: the FINAL request's logical
      // prompt (fresh input + cache reads + cache writes) and the window the
      // wire itself reported for the model that held it. Both stay null when
      // the wire did not say — the meter renders "unavailable", never a guess.
      // F5: itemized `iterations` name the final request; otherwise the latest
      // request's own reading does, and the summed usage only for one request.
      state.retainedContextTokens = Array.isArray(usage?.iterations) && usage.iterations.length > 0
        ? readClaudeCliRetainedContextTokens(usage)
        : state.requestContextTokens ?? (state.turnRequestCount <= 1 && !state.turnCompacted ? readClaudeCliRetainedContextTokens(usage) : null)
      state.turnRequestCount = 0
      state.turnCompacted = false
      // W3-F4. On a Codevalanche-served local model the denominator is the
      // engine's own window — the number this build already publishes BEFORE
      // the first run — and never the 200k Claude Code reports about the cloud
      // model of the same name. A local run with no resolvable engine window
      // reports NO window rather than the harness's: the meter then shows exact
      // tokens with no ratio, which is the honest answer. #52: on a vendor
      // gateway the reported window is Claude Code's own default; it is shown
      // (labelled harness_default) and never learned as the model's.
      const reportedLimits = localEngine ? null : readClaudeCliReportedModelLimits(event.modelUsage, executedModelIdentity.modelId())
      state.providerReportedContextWindowTokens = localEngine
        ? localEngine.effectiveWindowTokens ?? localEngine.maxWindowTokens ?? null
        : reportedLimits?.contextWindow ?? null
      if (nativeWindowRoute && reportedLimits) recordCodevalancheLearnedModelWindow({ harnessId: "claude-code", credentialRoute: windowRoute!.credentialRoute,
        selectedModelId: windowRoute!.selectedModelId, windowTokens: reportedLimits.contextWindow, maxOutputTokens: reportedLimits.maxOutputTokens }, options.usageEnv)
      // W3-F5, tokens. `usage.codevalanche` is engine-control's OWN measured
      // accounting for the turn it just served. When it is there it is the
      // better source on this route, and the ledger is told the counts are
      // provider-reported rather than worker-reported.
      const engineUsage = localEngine ? readCodevalancheEngineUsageExtension(usage) : null
      state.usageTelemetry = {
        provenance: engineUsage ? "provider_reported" : "worker_reported",
        inputTokens: engineUsage?.promptTokens ?? reportedUsage?.inputTokens ?? null,
        outputTokens: engineUsage?.predictedTokens ?? reportedUsage?.outputTokens ?? null,
        totalTokens: engineUsage
          ? engineUsage.promptTokens + engineUsage.predictedTokens
          : reportedUsage?.totalTokens ?? null,
        // The local facade has no prompt cache of Anthropic's kind, so a cache
        // count taken from the engine would be an invention. Null is "the
        // engine did not report one", which is exactly true.
        cacheCreationInputTokens: engineUsage ? null : reportedUsage?.cacheCreationInputTokens ?? null,
        cacheReadInputTokens: engineUsage ? null : reportedUsage?.cacheReadInputTokens ?? null,
        reasoningOutputTokens: engineUsage ? null : reportedUsage?.reasoningOutputTokens ?? null,
        // Session ids are resumable conversations, not provider request ids.
        // The SPI parser pins this null; carried through, never re-derived.
        providerRequestId: reportedUsage?.providerRequestId ?? null,
        durationMs: typeof event.duration_ms === "number" ? event.duration_ms : null,
        durationApiMs: typeof event.duration_api_ms === "number" ? event.duration_api_ms : null,
        ttftMs: typeof event.ttft_ms === "number" ? event.ttft_ms : null,
        ttftStreamMs: typeof event.ttft_stream_ms === "number" ? event.ttft_stream_ms : null,
        timeToRequestMs: typeof event.time_to_request_ms === "number" ? event.time_to_request_ms : null,
        timeToRequestFromSpawnMs: typeof event.time_to_request_from_spawn_ms === "number"
          ? event.time_to_request_from_spawn_ms
          : null,
        numTurns: typeof event.num_turns === "number" ? event.num_turns : null,
        stopReason: typeof event.stop_reason === "string" ? redactSessionText(event.stop_reason) : null,
        warmSpareClaimed: typeof event.warm_spare_claimed === "boolean" ? event.warm_spare_claimed : null,
      }
      emit.evidence({
        kind: "artifact",
        content: redactSessionText(JSON.stringify(redactSecretLikeStructure({
          format: "codevalanche.claude_cli.run_telemetry.v1",
          sessionPresent: state.sessionId !== null,
          planTier: options.planTier ?? null,
          rateLimit: state.rateLimit,
          usage,
          // W3-F5, cost. Local inference is free: the electricity is the
          // user's and no metered API was called. The harness's own figure is
          // kept beside it, named for what it is, so the row can still show
          // what Claude Code believed without publishing it as money spent.
          ...(localEngine
            ? {
              totalCostUsd: options.externalLocalServer ? null : 0,
              costBasis: options.externalLocalServer ? "unavailable" as const : "local_engine" as const,
              harnessReportedCostUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : null,
            }
            : {
              totalCostUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : null,
              costBasis: "provider_billing" as const,
            }),
          codevalancheTiming: {
            firstByteMs: sinceSpawn(state.firstByteAtMs),
            firstTokenMs: sinceSpawn(state.firstTokenAtMs),
            exitMs: sinceSpawn(now()),
            // Null is not zero. "No token was ever decoded" and "the token
            // arrived instantly" are different runs, and a benchmark that read
            // 0 for silence would report the best possible latency for the
            // worst possible run.
          },
          providerTiming: {
            durationMs: state.usageTelemetry.durationMs,
            durationApiMs: state.usageTelemetry.durationApiMs,
            ttftMs: state.usageTelemetry.ttftMs,
            ttftStreamMs: state.usageTelemetry.ttftStreamMs,
            timeToRequestMs: state.usageTelemetry.timeToRequestMs,
            timeToRequestFromSpawnMs: state.usageTelemetry.timeToRequestFromSpawnMs,
          },
          providerRun: {
            numTurns: state.usageTelemetry.numTurns,
            stopReason: state.usageTelemetry.stopReason,
            warmSpareClaimed: state.usageTelemetry.warmSpareClaimed,
          },
        }, CLAUDE_PROVIDER_EVIDENCE_POLICY))),
      })
      state.evidenceCount += 1
      // W3-F5, the account row. This store describes the ANTHROPIC-CLI
      // subscription: whose credential ran, what its rolling limit windows say,
      // what its last billed turn cost in tokens. A run on a Codevalanche-served
      // local model has none of that — no account, no quota, no metered turn —
      // so writing its tokens here would file local generation under the user's
      // Claude subscription, which is where a "you are near your limit" reading
      // would then come from. The run's own ledger claim still records it,
      // attributed to the local engine.
      if (localEngine || options.publishSubscriptionUsage === false) return
      writeCodevalancheDesktopProviderUsage(CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID, {
        fiveHourStatus: state.rateLimit?.status ?? null,
        fiveHourResetsAt: state.rateLimit?.resetsAt ?? null,
        rateLimitType: state.rateLimit?.rateLimitType ?? null,
        ...(state.rateLimit ? {
          isUsingOverage: state.rateLimit.isUsingOverage ?? null,
          overageStatus: state.rateLimit.overageStatus ?? null,
          overageResetsAt: state.rateLimit.overageResetsAt ?? null,
        } : {}),
        // Every rolling window the CLI reported this run (five_hour, weekly,
        // …), verbatim. Undefined when none arrived, so the store keeps the
        // previous credential-bound reading instead of erasing it.
        ...(state.rateLimitWindows ? { rateLimitWindows: state.rateLimitWindows } : {}),
        // Only stamped when the CLI actually reported a limit this run. On a
        // run with no rate_limit_event this stays null, the store keeps the
        // previous stamp, and the limit fields therefore stay dated by the
        // turn that really observed them rather than by the latest token write.
        rateLimitObservedAt: state.rateLimit ? Date.now() : null,
        // WHOSE quota this row describes. Without it the store cannot prove a
        // mismatch, so the merge above carried a signed-out account's limit
        // status onto the account the user had just signed in as. Resolved at
        // write time from the credential file the run authenticated with, and
        // published only as a digest - never as anything readable.
        credentialFingerprint: readClaudeCliUsageCredentialFingerprint(options.usageEnv ?? getEnvironment()),
        // Feeds the per-account usage row beside the provider-scoped one, so
        // two subscriptions keep their own limit readings side by side.
        connectionId: options.usageConnectionId ?? null,
        // Bound to the verified current credential marker that admitted this
        // run; never inferred from model, token, or rate-limit telemetry.
        planTier: options.planTier ?? null,
        // Same kernel-door reading as the telemetry above — the store must
        // never see a count the door refused to report. The rate-limit fields
        // above are unrelated to usage and keep their own reading.
        lastTurnInputTokens: reportedUsage?.inputTokens ?? null,
        lastTurnOutputTokens: reportedUsage?.outputTokens ?? null,
        // Parsed a few lines above and then dropped here, which made a turn that
        // read 200k cached tokens report as its 500 fresh ones. For Claude these
        // are not interchangeable: creation costs more than an ordinary input
        // token and a read costs far less, so collapsing them does not round the
        // number — it reports the wrong one, in the direction that makes heavy
        // cache use look free.
        lastTurnCacheReadInputTokens: reportedUsage?.cacheReadInputTokens ?? null,
        lastTurnCacheCreationInputTokens: reportedUsage?.cacheCreationInputTokens ?? null,
      }, options.usageEnv ?? getEnvironment(), {
        connectionRowOnly: options.usageConnectionScope === "profile",
        mergeRateLimitWindows: true,
      })
    }
  }
}
