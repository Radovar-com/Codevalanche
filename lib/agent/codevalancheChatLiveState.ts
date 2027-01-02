import { readCodevalancheStudioFormattingLocale } from "../localization/codevalancheStudioLocalization.ts"
import { presentApplicationError, type ApplicationErrorInfo } from "../errors/applicationError.ts"
import { RATE_LIMIT_EXCEEDED_ERROR_INFO } from "../security/rateLimitError.ts"
import type { CodevalancheAgentEvent } from "../agent/codevalancheAgentPlatformKernel.ts"
import { normalizeCodevalancheChatEvent, type CodevalancheChatEvent } from "../agent/codevalancheChatEvent.ts"
import {
  formatCodevalancheHarnessTokensPerSecond,
  type CodevalancheHarnessBackgroundWork,
  type CodevalancheHarnessGenerationSpeed,
  type CodevalancheHarnessTransportError,
  type CodevalancheHarnessWaiting,
} from "../agent/codevalancheAgentHarnessTelemetry.ts"
import type { StudioAction, StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import { redactCodevalancheAgentStudioProjectionText } from "../agent/codevalancheAgentStudioProjectionRedaction.ts"
import { describeCodevalancheShellCommand } from "../agent/codevalancheAgentShellCommandDisplay.ts"
// Lot E — E4 (F7).
import {
  decodeCodevalancheAgentChatStreamEvent,
  type CodevalancheAgentChatStreamOutput,
} from "../agent/codevalancheAgentChatStreamEvent.ts"
import { translateCodevalancheStudio as studioT } from "../localization/codevalancheStudioLocalization.ts"
import {
  acceptAgentChatSteerSignal,
  readAgentChatSteerSignalFromOutput,
  takeAgentChatSteerBoundary,
  type AgentChatSteerStreamState,
} from "../../app/studio/_components/containers/agentChatSteerStreamBoundary.ts"
// F05 (owner, 9 Oct 2026): one parser and one item seam for the words a turn streams, shared with the
// transcript that rebuilds a cut turn on the server. `itemId` keeps two items of one turn two paragraphs.
import {
  appendCodevalancheAssistantDelta,
  parseCodevalancheAssistantDeltaLine,
  type CodevalancheAssistantDelta,
} from "../agent/codevalancheAgentRunAnswerText.ts"

export { parseCodevalancheAssistantDeltaLine, type CodevalancheAssistantDelta }

type DispatchChatActionForConversation = (conversationKey: string, action: StudioAction) => void

/**
 * Where the streamed body of one assistant entry currently is: which item the
 * last delta came from and whether anything has been written yet. Kept beside
 * the run telemetry because both are per-conversation facts about the run in
 * flight, and both must be forgotten when the next run starts.
 */
/**
 * Item 2: the seam also carries where steered messages begin to count -- see
 * `agentChatSteerStreamBoundary.ts` for which harness signal says so.
 */
type AgentChatAssistantStreamSeam = AgentChatSteerStreamState & {
  entryId: string
  itemId: string | null
  hasText: boolean
}

/** The text to append for a delta (`appendCodevalancheAssistantDelta`); mutates `seam`. */
export function applyAssistantStreamItemSeam(
  seam: AgentChatAssistantStreamSeam,
  delta: Pick<CodevalancheAssistantDelta, "text" | "itemId">,
): string {
  return appendCodevalancheAssistantDelta(seam, delta)
}

export function readCodevalancheDesktopAssistantDeltaFromEvent(event: CodevalancheAgentEvent) {
  if (event.kind !== "tool.stdout") return null
  const payload = event.payload as { chunk?: unknown } | null
  const chunk = typeof payload?.chunk === "string" ? payload.chunk : ""
  return parseCodevalancheAssistantDeltaLine(chunk)
}

/**
 * The harness telemetry the working row shows, held per run.
 *
 * WHY IT IS SEPARATE STATE. A transport error and a generation rate arrive on
 * their own frames, but the row's label is rebuilt from whatever frame arrived
 * LAST. Without somewhere to remember them, a typed 503 would flash for one
 * frame and then be overwritten by the next generic "Running desktop agent" —
 * which is the RC-4 symptom expressed in the renderer instead of the provider.
 */
/**
 * One message the user sent into a run that was already going.
 *
 * WHY THE TWO STATES ARE SEPARATE. "Delivered" and "picked up" are different
 * facts and the composer has to be able to show the weaker one honestly:
 * `steering` means the harness took the bytes, `picked_up` means a turn
 * provably acted on them. Collapsing them would let the transcript claim the
 * agent read a message that only ever reached a pipe.
 */
type AgentChatSteer = {
  /** The run identity from the delivered/picked-up harness envelope. */
  readonly runId: string
  readonly messageId: string
  state: "steering" | "picked_up"
  /** The turn the message was written into, as the harness names turns. */
  deliveredTurnId: string | null
  /** The turn that consumed it; null until a pickup is recorded. */
  turnId: string | null
  /** Null until pickup: before that, nobody knows which turn will take it. */
  sameTurn: boolean | null
  deliveredAt: string | null
  pickedUpAt: string | null
}

export type AgentChatHarnessTelemetry = {
  activityRunId?: string
  activityLabel?: string | null
  command?: { itemId: string; label: string } | null
  transportError: (CodevalancheHarnessTransportError & { errorInfo?: ApplicationErrorInfo }) | null
  /** W2-H48: the turn is alive and the model has not spoken yet. */
  waiting: CodevalancheHarnessWaiting | null
  generationSpeed: CodevalancheHarnessGenerationSpeed | null
  /**
   * W2-A04: what the harness left RUNNING. The row said "Running desktop
   * agent" for 4 h 38 min while a `node server.mjs` the agent had started was
   * the only thing keeping the run open (run_14_354ce1a2, lot D19).
   */
  backgroundWork: CodevalancheHarnessBackgroundWork | null
  /** In the order the user sent them, which is the order the transcript shows. */
  steers: AgentChatSteer[]
  /** The item seam of the assistant entry being streamed; see `applyAssistantStreamItemSeam`. */
  assistantStream?: AgentChatAssistantStreamSeam | null
}

export function createAgentChatHarnessTelemetry(): AgentChatHarnessTelemetry {
  return { transportError: null, waiting: null, generationSpeed: null, backgroundWork: null, steers: [], assistantStream: null }
}

/**
 * Forget everything the previous run said about itself. A transport error is
 * the PRODUCING run's fact: left in place it prefixed every label of the next
 * run  a different model, working fine  with "Harness error: ..." until a
 * generation-speed frame happened to clear it (D1, 0.2.7040). The rate goes
 * with it: it measured the old run's tokens. Steers stay: they are messages
 * the user sent, not activity labels. Each receipt keeps its run id so a late
 * acknowledgement cannot update a same-named message from another run.
 */
export function resetAgentChatHarnessTelemetryForRun(telemetry: AgentChatHarnessTelemetry, runId: string): void {
  telemetry.activityRunId = runId
  telemetry.activityLabel = null
  telemetry.command = null
  telemetry.transportError = null
  telemetry.waiting = null
  telemetry.generationSpeed = null
  telemetry.assistantStream = null
  telemetry.backgroundWork = null
}

/**
 * Agent D (5 Dec 2026, T03): the newest journal `seq` of the producing run
 * already applied, per telemetry. A replayed event (same or older seq) wrote
 * its delta a second time ("BETABETA"); it is now applied once. Kept beside
 * the telemetry, not in it: the telemetry's shape is a frozen contract.
 */
const appliedSeqByTelemetry = new WeakMap<AgentChatHarnessTelemetry, { runId: string; seq: number }>()

function isReplayedAgentChatEvent(telemetry: AgentChatHarnessTelemetry | null | undefined, event: CodevalancheAgentEvent): boolean {
  const seq = event.seq
  if (!telemetry || !Number.isSafeInteger(seq) || seq <= 0) return false
  const applied = appliedSeqByTelemetry.get(telemetry)
  if (applied && applied.runId === event.runId && seq <= applied.seq) return true
  appliedSeqByTelemetry.set(telemetry, { runId: event.runId, seq })
  return false
}

/** The exact words the transcript puts next to a steered message. */
export function describeAgentChatSteerState(steer: AgentChatSteer): string {
  if (steer.state === "steering") return "Steering"
  if (steer.sameTurn === true) return "Picked up in this turn"
  if (steer.sameTurn === false) return "Picked up in the next turn"
  return "Picked up"
}

/** Fold a validated delivery without demoting an already confirmed pickup. */
export function recordAgentChatHarnessSteerDelivery(
  telemetry: AgentChatHarnessTelemetry,
  delivery: { runId: string; messageId: string; turnId: string | null; deliveredAt: string | null },
): boolean {
  const existing = telemetry.steers.find(({ runId, messageId }) =>
    runId === delivery.runId && messageId === delivery.messageId,
  )
  if (existing) {
    existing.deliveredTurnId ??= delivery.turnId
    existing.deliveredAt ??= delivery.deliveredAt
    return false
  }
  telemetry.steers.push({
    runId: delivery.runId,
    messageId: delivery.messageId,
    state: "steering",
    deliveredTurnId: delivery.turnId,
    turnId: null,
    sameTurn: null,
    deliveredAt: delivery.deliveredAt,
    pickedUpAt: null,
  })
  return true
}

/**
 * Fold one event into the run's telemetry. Returns true when something
 * changed, so a caller can rebuild the row without re-rendering on every
 * unrelated frame.
 */
export function applyAgentChatHarnessTelemetryEvent(
  telemetry: AgentChatHarnessTelemetry,
  event: CodevalancheAgentEvent,
): boolean {
  return applyAgentChatHarnessTelemetryOutput(telemetry, decodeCodevalancheAgentChatStreamEvent(event, { readSteer: false }))
}

function applyAgentChatHarnessTelemetryOutput(
  telemetry: AgentChatHarnessTelemetry,
  output: CodevalancheAgentChatStreamOutput | null,
  onSteerReceiptsChanged?: () => void,
): boolean {
  if (!output) return false
  const transportError = output.transportError
  if (transportError) {
    telemetry.transportError = isAgentChatRateLimitError(transportError)
      ? { ...transportError, errorInfo: { ...RATE_LIMIT_EXCEEDED_ERROR_INFO, retryable: transportError.retryable } }
      : transportError
    // A failure is not a wait. Whatever the row was saying about prefill, the
    // harness has just said something more important.
    telemetry.waiting = null
    return true
  }
  // W2-H48: the harness is alive and the model has not answered yet. Hearing
  // this RETIRES the previous attempt's reason: the run recovered, and a row
  // that keeps repeating "Harness retrying: stream disconnected" while the
  // model reads the prompt is describing a minute that has already passed.
  const waiting = output.waiting
  if (waiting) {
    telemetry.waiting = waiting
    telemetry.transportError = null
    return true
  }
  // W2-A04: what is still running when the model has stopped. Read before the
  // rate, because a run that is holding for background work produces no tokens
  // and would otherwise show nothing at all.
  const backgroundWork = output.backgroundWork
  if (backgroundWork) {
    // BUGURI-LIVE-20261009 #2: the command the row names stopped holding the
    // turn. Only THAT row goes; an end for another task changes nothing.
    if (backgroundWork.state === "foreground_command_ended") {
      const current = telemetry.backgroundWork
      if (current?.state !== "foreground_command" || current.tasks[0]?.id !== backgroundWork.tasks[0]?.id) return false
      telemetry.backgroundWork = null
      return true
    }
    telemetry.backgroundWork = backgroundWork
    return true
  }
  const generationSpeed = output.generationSpeed
  if (generationSpeed) {
    telemetry.generationSpeed = generationSpeed
    // Tokens again means the turn moved on from whatever it was holding for.
    // A `stopped` note (F3) says what already ended, so it stays for the turn.
    if (telemetry.backgroundWork?.state !== "stopped") telemetry.backgroundWork = null
    // A run that is producing tokens again is no longer stuck on the transport
    // error that preceded it, so the row stops repeating a stale reason.
    telemetry.transportError = null
    telemetry.waiting = null
    return true
  }
  const steerDelivered = output.steerDelivered
  if (steerDelivered) {
    // #77: the harness took a message, so a run held after its answer has a turn
    // again; the hold is said anew if its background work still holds it after.
    if (telemetry.backgroundWork?.state === "held") telemetry.backgroundWork = null
    if (recordAgentChatHarnessSteerDelivery(telemetry, steerDelivered)) onSteerReceiptsChanged?.()
    return true
  }
  const steerWithdrawn = output.steerWithdrawn
  if (steerWithdrawn) {
    // Given back: the working line no longer says that the agent will read it.
    const index = telemetry.steers.findIndex((entry) => entry.state === "steering"
      && entry.runId === steerWithdrawn.runId && entry.messageId === steerWithdrawn.messageId)
    if (index < 0) return false
    telemetry.steers.splice(index, 1)
    onSteerReceiptsChanged?.()
    return true
  }
  const steerPickedUp = output.steerPickedUp
  if (steerPickedUp) {
    const existing = telemetry.steers.find((entry) =>
      entry.runId === steerPickedUp.runId && entry.messageId === steerPickedUp.messageId,
    )
    // A pickup for a delivery this projection never saw is still the truth
    // about the run — a reconnecting client joins mid-stream all the time —
    // so it is recorded rather than dropped for want of its predecessor.
    const receiptChanged = existing?.state !== "picked_up" || existing.sameTurn !== steerPickedUp.sameTurn
    const target = existing ?? {
      runId: steerPickedUp.runId,
      messageId: steerPickedUp.messageId,
      state: "steering" as const,
      deliveredTurnId: steerPickedUp.deliveredTurnId,
      turnId: null,
      sameTurn: null,
      deliveredAt: null,
      pickedUpAt: null,
    }
    if (!existing) telemetry.steers.push(target)
    target.state = "picked_up"
    target.turnId = steerPickedUp.turnId
    target.sameTurn = steerPickedUp.sameTurn
    target.deliveredTurnId = target.deliveredTurnId ?? steerPickedUp.deliveredTurnId
    target.pickedUpAt = steerPickedUp.pickedUpAt
    if (receiptChanged) onSteerReceiptsChanged?.()
    return true
  }
  // Any other stdout line is the model's own output. It is no longer only
  // reading the prompt, whatever the last waiting frame said.
  if (telemetry.waiting) {
    telemetry.waiting = null
    return true
  }
  return false
}

/** Provider-side categories a harness may put where a typed code would go. */
const PROVIDER_RETRY_CATEGORY = /^(?:rate[_ ]?limit(?:ed|_error)?|too[_ ]many[_ ]requests|overloaded(?:_error)?)$/iu

function isAgentChatRateLimitError(error: CodevalancheHarnessTransportError): boolean {
  return error.status === 429 || /rate[_ ]?limit|too[_ ]many[_ ]requests/iu.test(error.code ?? "")
}

/** Where the harness is on its retry ladder, in the reader's language. */
function describeAgentChatRetryStep(error: NonNullable<AgentChatHarnessTelemetry["transportError"]>): string {
  // The harness's own wait, which already honours the provider's Retry-After.
  // Rounded up: "in 0 s" would read as "now" while the harness still waits.
  const seconds = error.retryDelayMs !== null && error.retryDelayMs > 0 ? Math.ceil(error.retryDelayMs / 1000) : null
  return !error.retryable
    ? studioT("studio.run.retryStopping")
    : error.attempt !== null && error.maxAttempts !== null
      ? seconds !== null
        ? studioT("studio.run.retryCountedIn", { attempt: error.attempt, max: error.maxAttempts, seconds })
        : studioT("studio.run.retryCounted", { attempt: error.attempt, max: error.maxAttempts })
      : seconds !== null
        ? studioT("studio.run.retryIn", { seconds })
        : studioT("studio.run.retrying")
}

/**
 * Sabotage probe 2 (27 Nov 2026): with the network cut mid-answer, Claude Code
 * retries with `{"subtype":"api_retry","error_status":null,"error":"unknown"}`
 * -- no status, no code -- and the row read "The AI app (Claude/Codex) is
 * retrying: unknown" for 150 s. A retry that names no status and no code and
 * whose words are the harness's "unknown" or a socket failure is a connection
 * that dropped: it says so, and how far the retries are.
 */
const CONNECTION_RETRY_REASON = /^(?:unknown|The harness reported a transport error with no detail\.)$|connection (?:error|refused|reset|closed|lost)|network|ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/iu

function isAgentChatConnectionRetry(error: NonNullable<AgentChatHarnessTelemetry["transportError"]>): boolean {
  return error.retryable && error.status === null && !error.code && CONNECTION_RETRY_REASON.test(error.reason.trim())
}

/**
 * Q83 (lot D — D6; RAPORT-ZI-20260925.md §2): a provider-side retry in plain
 * words and in the reader's language — "Z.ai is limiting requests — retry 2 of
 * 5 in 20 s". A GLM-5.2 run on a Z.ai key read "Harness retrying: rate_limit"
 * for 1 min 26 s and more: no provider, no wait, no count, no end in sight.
 *
 * Only when there is something plain to say: a run that names its provider,
 * or a rate limit (429) / an overloaded provider (529) from any harness. A
 * typed refusal from the person's own local engine (`slot_queue_full`,
 * `codevalanche_*`) keeps the RC-4 line with its code, the one thing that
 * tells the person what to fix there.
 */
function describeAgentChatProviderRetry(error: NonNullable<AgentChatHarnessTelemetry["transportError"]>): string | null {
  const typedCode = error.code && !PROVIDER_RETRY_CATEGORY.test(error.code) ? error.code : null
  if (typedCode && !error.provider) return null
  const kind = isAgentChatRateLimitError(error)
    ? "limited"
    : error.status === 529 || /overloaded/iu.test(error.code ?? "")
      ? "overloaded"
      : null
  if (!kind && !error.provider) return null
  const provider = error.provider ?? studioT("studio.run.providerUnnamed")
  const retry = describeAgentChatRetryStep(error)
  if (kind === "limited") {
    return presentApplicationError(error.errorInfo ?? RATE_LIMIT_EXCEEDED_ERROR_INFO, (key) => studioT(
      key === "errors.limits.exceeded" ? "studio.run.providerRateLimited" : "studio.run.providerError",
      { provider, retry },
    ))
  }
  return studioT(
    kind === "overloaded" ? "studio.run.providerOverloaded" : "studio.run.providerError",
    { provider, retry },
  )
}

/**
 * The working-row label, with the harness's own truth in front of it.
 *
 * RC-4: a typed refusal the harness is retrying is shown at once, with the real
 * reason, instead of "Running desktop agent" for minutes.
 * Q83: a provider's own refusal reads as a plain sentence (see above).
 * RC-5: a rate is appended ONLY when the runtime measured both the predicted
 * token count and the duration that produced them. The catalog's static
 * `speedTier` can never reach this function.
 */
export function decorateDesktopProtocolRunningStatusLabel(
  label: string | null,
  telemetry: AgentChatHarnessTelemetry | null | undefined,
): string | null {
  if (!telemetry) return label
  const error = telemetry.transportError
  if (error) {
    if (isAgentChatConnectionRetry(error)) return studioT("studio.run.connectionLost", { retry: describeAgentChatRetryStep(error) })
    const plain = describeAgentChatProviderRetry(error)
    if (plain) return plain
    const detail = error.code && !error.reason.includes(error.code)
      ? `${error.code} · ${error.reason}`
      : error.reason
    // 9 Oct 2026: in the reader's language (it was English in all 17); the
    // detail is the harness's own code and reason, shown as reported.
    return studioT(error.retryable ? "studio.run.harnessRetrying" : "studio.run.harnessError", { detail })
  }
  // W2-A04: a run whose model has finished but whose harness still holds live
  // background work says so, and names the command when one is holding the
  // turn. It replaces the label rather than decorating it: "Running desktop
  // agent" was the exact sentence that hid a 4 h 38 min hold.
  const backgroundWork = telemetry.backgroundWork
  if (backgroundWork) {
    if (backgroundWork.state === "foreground_command") {
      const target = backgroundWork.tasks[0]?.description
      if (target) return studioT("studio.core.agentForegroundCommandHolding", { target })
    } else if (backgroundWork.state !== "stopped") {
      // F3: a `stopped` note is the row's to show; the running label stays the run's own.
      return studioT(
        backgroundWork.state === "released"
          ? "studio.core.agentBackgroundWorkReleased"
          : "studio.core.agentBackgroundWorkHeld",
        { count: String(backgroundWork.taskCount) },
      )
    }
  }
  // W2-H48: the honest name for a local turn's first minutes. A spinner and a
  // stale failure were the only two things this row could say while a 27B
  // model read a 42 KB prompt; both were wrong, and the second was alarming.
  const waiting = telemetry.waiting
  // L2-G (H94): before the prompt can be read, the weights have to be in
  // memory. The engine said "starting" for the whole ~91 s load on 0.2.7778;
  // the row now says it too. No duration is claimed beyond the plain fact that
  // a large model can take a while — the elapsed clock already sits beside it.
  // Check of 1.1.58: waiting for another conversation's turn on another model.
  if (waiting?.phase === "turn") {
    // Check of 1.1.58: another conversation's turn on the same model has the engine.
    return waiting.modelLabel
      ? studioT("studio.run.localModelWaitingTurn", { model: waiting.modelLabel })
      : studioT("studio.run.localModelWaitingTurnUnnamed")
  }
  if (waiting?.phase === "automation") return studioT("studio.run.answerWaitsForAutomation")
  if (waiting?.phase === "queued") {
    return waiting.modelLabel
      ? studioT("studio.run.localModelQueued", { model: waiting.modelLabel })
      : studioT("studio.run.localModelQueuedUnnamed")
  }
  if (waiting?.phase === "loading") {
    return waiting.modelLabel
      ? studioT("studio.run.localModelLoading", { model: waiting.modelLabel })
      : studioT("studio.run.localModelLoadingUnnamed")
  }
  if (waiting?.phase === "prefill") {
    const seconds = Math.max(0, Math.round(waiting.elapsedMs / 1000))
    return waiting.promptTokens === null
      ? studioT("studio.run.localModelReadingPromptUnsized", { seconds })
      : studioT("studio.run.localModelReadingPrompt", {
        tokens: waiting.promptTokens.toLocaleString(readCodevalancheStudioFormattingLocale()),
        seconds,
      })
  }
  if (!label) return label
  const rate = formatCodevalancheHarnessTokensPerSecond(telemetry.generationSpeed)
  return rate ? `${label} · ${rate}` : label
}

function applyLiveTransition(input: {
  conversationKey: string
  assistantEntryId: string
  event: CodevalancheAgentEvent
  normalizedEvent?: CodevalancheChatEvent
  skipApprovalWaitingLabel?: true
  telemetry?: AgentChatHarnessTelemetry | null
  onSteerReceiptsChanged?: () => void
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: DispatchChatActionForConversation
}): CodevalancheAssistantDelta | null {
  // The conversation reuses this telemetry ref across turns; activity belongs
  // to the producing run and must never label the next run's startup.
  if (input.telemetry && input.telemetry.activityRunId !== input.event.runId) {
    resetAgentChatHarnessTelemetryForRun(input.telemetry, input.event.runId)
  }
  if (isReplayedAgentChatEvent(input.telemetry, input.event)) return null
  const output = (input.normalizedEvent ?? normalizeCodevalancheChatEvent(input.event, { readHistoricalEvidence: false })).output
  const parsedDelta = output?.assistantDelta ?? null
  // Item 2: what the harness says about a steered message (read by the model,
  // or only delivered) decides where the run's next item is shown.
  const steerSignal = parsedDelta ? null : readAgentChatSteerSignalFromOutput(output, input.event.runId)
  if (steerSignal) {
    const confirmed = acceptAgentChatSteerSignal(resolveAssistantStreamSeam(input.telemetry, input.assistantEntryId), steerSignal)
    if (confirmed) {
      input.dispatchChatActionForConversation(input.conversationKey, {
        type: "chat/markLocalEntrySteerSegments", entryId: input.assistantEntryId, ...confirmed,
      })
    }
  }
  // The returned delta carries the text AS APPENDED (seam included), so a
  // caller mirroring the streamed body sees exactly what the transcript shows.
  let delta = parsedDelta
  if (parsedDelta?.text) {
    const seam = resolveAssistantStreamSeam(input.telemetry, input.assistantEntryId)
    delta = { ...parsedDelta, text: applyAssistantStreamItemSeam(seam, parsedDelta) }
    // The paragraph break the seam put in front of a new item belongs to
    // neither piece: the piece under a steer starts at its first word.
    const skip = delta.text.length - parsedDelta.text.length
    const steeredBefore = takeAgentChatSteerBoundary(seam, parsedDelta.itemId, skip)
    seam.streamedLength = (seam.streamedLength ?? 0) + delta.text.length
    if (steeredBefore.length > 0) {
      input.dispatchChatActionForConversation(input.conversationKey, {
        type: "chat/markLocalEntrySteerSegments",
        entryId: input.assistantEntryId,
        steerMessageIds: steeredBefore,
        skip,
      })
    }
  }
  if (delta?.text) {
    input.dispatchChatActionForConversation(input.conversationKey, {
      type: "chat/appendLocalEntryBody",
      entryId: input.assistantEntryId,
      text: delta.text,
    })
  }
  const telemetryChanged = input.telemetry
    ? applyAgentChatHarnessTelemetryOutput(input.telemetry, output, input.onSteerReceiptsChanged)
    : false
  const nativeLabel = readNativeCommandActivity(output, input.telemetry)
  const skipEventLabel = input.event.kind === "approval.requested" && input.skipApprovalWaitingLabel
  const baseLabel = delta?.text
    ? "Receiving response..."
    : nativeLabel ?? (skipEventLabel ? null : buildDesktopProtocolRunningStatusLabelFromAgentEvent(input.event))
  if (input.telemetry && (nativeLabel || delta?.text)) {
    input.telemetry.activityLabel = baseLabel
    // Q83 (lot D — D6): the model is answering or working again, so the retry
    // it was waiting on succeeded. Without this, a cloud run — which never
    // sends the local engine's speed envelope — kept "is limiting requests —
    // retry 2 of 5" on its row for the rest of the turn.
    if (input.telemetry.transportError?.retryable) input.telemetry.transportError = null
  }
  const label = decorateDesktopProtocolRunningStatusLabel(
    baseLabel === "Running desktop agent..."
      ? input.telemetry?.activityLabel ?? baseLabel
      : baseLabel ?? (telemetryChanged ? input.telemetry?.activityLabel ?? "Running desktop agent..." : null),
    input.telemetry,
  )
  if (!label) return delta
  const chatState = input.getConversationChatState(input.conversationKey)
  if (chatState.runningStatusLabel === label) return delta
  input.dispatchChatActionForConversation(input.conversationKey, {
    type: "chat/setRunningProgress",
    elapsedMs: chatState.runningElapsedMs,
    label,
  })
  return delta
}

/**
 * Seams for callers that pass no telemetry ref (tests, secondary surfaces).
 * Bounded: an entry id is one streamed turn, and a few dozen is plenty.
 */
const DETACHED_ASSISTANT_STREAM_SEAMS = new Map<string, AgentChatAssistantStreamSeam>()
const DETACHED_ASSISTANT_STREAM_SEAM_LIMIT = 64

function resolveAssistantStreamSeam(
  telemetry: AgentChatHarnessTelemetry | null | undefined,
  entryId: string,
): AgentChatAssistantStreamSeam {
  if (telemetry) {
    if (telemetry.assistantStream?.entryId !== entryId) {
      telemetry.assistantStream = { entryId, itemId: null, hasText: false }
    }
    return telemetry.assistantStream!
  }
  const existing = DETACHED_ASSISTANT_STREAM_SEAMS.get(entryId)
  if (existing) return existing
  const created: AgentChatAssistantStreamSeam = { entryId, itemId: null, hasText: false }
  DETACHED_ASSISTANT_STREAM_SEAMS.set(entryId, created)
  while (DETACHED_ASSISTANT_STREAM_SEAMS.size > DETACHED_ASSISTANT_STREAM_SEAM_LIMIT) {
    const oldest = DETACHED_ASSISTANT_STREAM_SEAMS.keys().next().value
    if (oldest === undefined) break
    DETACHED_ASSISTANT_STREAM_SEAMS.delete(oldest)
  }
  return created
}

function readNativeCommandActivity(
  output: CodevalancheAgentChatStreamOutput | null,
  telemetry?: AgentChatHarnessTelemetry | null,
): string | null {
  if (!output) return null
  // Lot E — E4 (F7): Claude Code's running command, from its plan envelope.
  const claudeActivity = readClaudePlanCommandActivity(output, telemetry)
  if (claudeActivity !== undefined) return claudeActivity
  const activity = output.command
  if (!activity) return null
  if (activity.phase === "output") {
    const command = telemetry?.command
    return command && command.itemId === activity.itemId
      ? studioT("studio.core.agentPlanActivityRunning", { target: command.label })
      : studioT("studio.remaining.commandActive")
  }
  // Q2: the command the agent meant, never the shell that carried it.
  const shown = describeCodevalancheShellCommand(activity.command, { actions: activity.actions })
  const command = shown
    ? redactCodevalancheAgentStudioProjectionText(shown).replace(/\s+/g, " ").trim()
    : ""
  const label = command.length > 180 ? `${command.slice(0, 177)}...` : command
  if (telemetry) telemetry.command = label && activity.itemId !== null && activity.phase === "started"
    ? { itemId: activity.itemId, label } : null
  if (activity.phase === "started") return label
    ? studioT("studio.core.agentPlanActivityRunning", { target: label })
    : studioT("studio.remaining.commandActive")
  // Codex reports a command its approval reviewer turned down as `declined`, with no exit code:
  // it never ran, so the line must not read "Done" (installed 0.2.8756, 4 Oct 2026).
  const prefix = activity.status === "declined"
    ? studioT("studio.steps.status.denied")
    : activity.status === "failed" || (activity.exitCode !== null && activity.exitCode !== 0)
      ? studioT("studio.core.agentPlanHeaderFailed") : studioT("studio.core.done")
  return label ? `${prefix}: ${label}` : prefix
}

/** Lot E — E4 (F7): the id `telemetry.command` carries while it names Claude's running command. */
const CLAUDE_PLAN_COMMAND_ITEM_ID = "claude_cli:plan_activity"

/**
 * Lot E — E4 (F7; R3 divergence table): Claude Code publishes the command it
 * is running in its plan envelope (`activity.kind === "run"`, written by
 * `claudeCliStreamCollector.ts`), and the row names it the way it names
 * Codex's: "Running npm test". When the envelope moves on (the tool returned),
 * the row stops naming it rather than claiming it still runs. There is no
 * "Done:"/"Failed:" line for Claude: the envelope does not carry the outcome
 * (the steps list does). `undefined` when the line is not a Claude plan envelope.
 */
function readClaudePlanCommandActivity(
  output: CodevalancheAgentChatStreamOutput,
  telemetry?: AgentChatHarnessTelemetry | null,
): string | null | undefined {
  const plan = output.plan
  if (!plan || plan.source !== "claude_cli") return undefined
  const shown = plan.activity?.kind === "run" && plan.activity.target
    ? redactCodevalancheAgentStudioProjectionText(plan.activity.target).replace(/\s+/g, " ").trim()
    : ""
  const label = shown.length > 180 ? `${shown.slice(0, 177)}...` : shown
  if (label) {
    if (telemetry) telemetry.command = { itemId: CLAUDE_PLAN_COMMAND_ITEM_ID, label }
    return studioT("studio.core.agentPlanActivityRunning", { target: label })
  }
  if (telemetry?.command?.itemId === CLAUDE_PLAN_COMMAND_ITEM_ID) {
    telemetry.command = null
    telemetry.activityLabel = null
  }
  return null
}

export function buildDesktopProtocolRunningStatusLabelFromAgentEvent(
  event: CodevalancheAgentEvent,
): string | null {
  const payload = readCodevalancheAgentEventPayloadRecord(event)
  const capabilityId = typeof payload.capabilityId === "string" ? payload.capabilityId : ""
  const scope = typeof payload.scope === "string" ? payload.scope : ""

  if (event.kind === "tool.started") {
    if (capabilityId === "planner.propose") return "Planning run..."
    // Written before the agent's process starts, which can take long on a busy PC. Its first words say that it runs.
    if (capabilityId === "external_agent.run") return "Starting desktop agent..."
    if (capabilityId === "terminal.exec") return "Verifying changes..."
    return "Running tool..."
  }
  // #139: a Codex line written once, as marked evidence, labels the row as its stdout copy did.
  if (event.kind === "tool.stdout" || event.kind === "tool.stderr" || (event.kind === "evidence.added" && payload.stdoutLine === true)) {
    if (capabilityId === "external_agent.run") return "Running desktop agent..."
    if (capabilityId === "terminal.exec") return "Verifying changes..."
  }
  if (event.kind === "tool.resolved") {
    if (capabilityId === "planner.propose") return "Plan ready..."
    if (capabilityId === "external_agent.run") return "Preparing review..."
    if (capabilityId === "terminal.exec") return "Checks complete..."
  }
  if (event.kind === "approval.requested") {
    if (scope === "remote.execute") return "Waiting for permission..."
    if (scope === "terminal.exec") return "Waiting to verify..."
  }
  if (event.kind === "approval.granted" || event.kind === "approval.batched") {
    if (scope === "remote.execute") return "Permission granted..."
    if (scope === "terminal.exec") return "Verification allowed..."
  }
  if (event.kind === "external_diff.decision_requested") return "Reviewing changes..."
  if (event.kind === "external_diff.decided") return "Applying changes..."
  // P09 P6: the end of a run is the engine's verdict (`nativeRunStatus`), never a label read from its event.

  return null
}

function readCodevalancheAgentEventPayloadRecord(event: CodevalancheAgentEvent): Record<string, unknown> {
  return event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown>
    : {}
}

/** Input facts for the live slice; the owner retains telemetry and the item seam. */
export type CodevalancheChatLiveInput = Omit<Parameters<typeof applyLiveTransition>[0], "event" | "normalizedEvent" | "dispatchChatActionForConversation">
export type CodevalancheChatLiveProjection = { delta: CodevalancheAssistantDelta | null; actions: StudioAction[] }

/** Reduces live facts into a renderable transition without performing UI dispatch. */
export function reduceCodevalancheChatLiveEvent(input: CodevalancheChatLiveInput, normalizedEvent: CodevalancheChatEvent): CodevalancheChatLiveProjection {
  const actions: StudioAction[] = []
  const delta = applyLiveTransition({ ...input, event: normalizedEvent.recordedEvent, normalizedEvent,
    dispatchChatActionForConversation: (_conversationKey, action) => actions.push(action),
  })
  return { delta, actions }
}
