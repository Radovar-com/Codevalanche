import { markLocalFallback } from "../client-runtime/codevalancheLocalFallback.ts"
import { CODEVALANCHE_ROUTE_NO_LIMIT, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes, agentMessageRunStatuses, agentMessageSse } from "../generated/contracts/agent-message/index.ts"
import type { AgentMessageResponses, AgentMessageSendFrames } from "./codevalancheAgentMessage.generated.ts"
import { codevalancheAgentLiveRunningWorkRequests } from "../generated/contracts/workspace-routes/index.ts"
import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiRuntime.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheRunningWorkObservationFrame } from "./codevalancheAgentRunningWork.ts"
import type { CodevalancheProjectsActionChange } from "../projects/codevalancheProjectsActionChanges.ts"
import { createCodevalancheAgentStreamDeadline } from "./codevalancheAgentSendReceiptDeadline.ts"

import {
  isCodevalancheAgentApiResponse,
  isCodevalancheAgentEvent,
  parseCodevalancheAgentProtocolResponse,
  parseCodevalancheAgentProtocolSseEvent,
  readCodevalancheAgentProtocolStreamMessage,
} from "./codevalancheAgentProtocolParsers.ts"
import { isCodevalancheAgentProtocolLagged } from "./codevalancheAgentProtocolDeliveryProjection.ts"
import {
  isCodevalancheAgentRunStreamHeartbeat,
  type CodevalancheAgentRunStreamHeartbeat,
} from "./codevalancheAgentRunStreamHeartbeat.ts"

function isProjectsActionChange(value: unknown, runId: string): value is CodevalancheProjectsActionChange {
  if (!value || typeof value !== "object") return false
  const change = value as Partial<CodevalancheProjectsActionChange>
  return change.runId === runId && typeof change.activityId === "string" && change.activityId.trim().length > 0
    && change.activityId.length <= 256
    && !Array.from(change.activityId).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
}

export type CodevalancheAgentProtocolStreamFetch = (
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
    cache?: RequestCache
  },
) => Promise<{
  ok: boolean
  status?: number
  headers?: { get(name: string): string | null }
  body?: ReadableStream<Uint8Array> | null
  json?: () => Promise<unknown>
}>

// Cancellation is cleanup. A slow driver must not hold a terminal answer or
// mask the original exception. cancel() synchronously releases pending reads.
async function cancelStream(source: Pick<ReadableStream<Uint8Array>, "cancel">): Promise<void> {
  try {
    await source.cancel()
  } catch {
    markLocalFallback("stream.cancel")
  }
}

export type CodevalancheAgentProtocolDiagnostic = {
  level: "warn"
  code:
    | "malformed_sse_event"
    | "sse_projection_lagged"
    | "sse_projection_replayed_from_durable_log"
    | "sse_projection_recovery_incomplete"
  message: string
}

export const CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT = 1_048_576
const CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES = 64 * 1024
const SEND_DECISION_FRAME_MAX_BYTES = 64 * 1024
// The observer's idle deadline keeps healthy connections open.
const fetchWatchedRun = codevalancheRouteFetchWithin(null)

/**
 * How many live events may wait behind an open gap before recovery is declared
 * impossible. A gap is closed from the durable log; holding an unbounded number
 * of events while waiting for it would trade one defect for another. Reaching
 * this bound produces an explicit incomplete result -- never a silent skip.
 */
export const CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT = 512

export type CodevalancheAgentStudioSendFinal = CodevalancheAgentApiResponse & Pick<AgentMessageSendFrames["final_response"], "nativeTerminalOutcome"> & {
  receipt?: AgentMessageResponses["runs.start"]["receipt"]
  headSeq?: number
  finalText?: string
  usageRateLimit?: unknown
  assistantBodySha256?: string
}

function readPositiveEventSeq(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

type SendDecisionFrame = AgentMessageSendFrames["run_decisions"]

function isDecisionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
}

function isDecisionIdList(value: unknown) {
  return Array.isArray(value) && value.length <= 64 && value.every(isDecisionId)
}

function isSendDecisionFrame(data: unknown, runId: string, cursor: number): data is SendDecisionFrame {
  if (!data || typeof data !== "object") return false
  const frame = data as Partial<SendDecisionFrame>
  if (frame.runId !== runId || frame.stateSeq !== cursor) return false
  const decision = frame.decisions
  if (decision === null) return true
  if (!decision || !agentMessageRunStatuses.some(status => status === decision.status)
    || typeof decision.cancelRequested !== "boolean"
    || !isDecisionIdList(decision.pendingApprovalIds) || !isDecisionIdList(decision.requestedApprovalToolIds)
    || (decision.planId !== null && !isDecisionId(decision.planId))
    || (decision.runningExternalToolCallId !== null && !isDecisionId(decision.runningExternalToolCallId))) return false
  const { activeTool, question } = decision
  return (activeTool === null || Boolean(activeTool && isDecisionId(activeTool.capabilityId)
    && ["reversible", "boundary_only", "non_cancelable_after_start"].includes(activeTool.cancelPolicy)))
    && (question === null || Boolean(question && isDecisionId(question.requestId) && isDecisionId(question.toolCallId)
      && isDecisionId(question.providerId) && ["waiting", "answered", "resuming", "resumed", "cancelled", "timed_out"].includes(question.status)))
}

type SendRunStateFrame = AgentMessageSendFrames["run_state"]

/**
 * P09 P2: the engine's own state after a change (`run_state`), for the event
 * just delivered. `partial` frames carry only the status and the Stop flag.
 */
function isSendRunStateFrame(data: unknown, runId: string, cursor: number): data is SendRunStateFrame {
  if (!data || typeof data !== "object") return false
  const frame = data as Partial<SendRunStateFrame>
  if (frame.state !== undefined) {
    if (!frame.state || frame.state.status !== frame.status || frame.state.cancelRequested !== frame.cancelRequested) return false
    const boundary = frame.state.stopBoundary
    if (!boundary || !["none", "requested", "waiting_safe_boundary", "waiting_non_cancelable_boundary", "diff_review_pending", "cancelled"].includes(boundary.phase)
      || (boundary.whenClosed !== undefined && (typeof boundary.whenClosed !== "boolean" || boundary.phase !== "cancelled"))
      || (boundary.capabilityId != null && typeof boundary.capabilityId !== "string")) return false
  }
  const isObjectOrNull = (value: unknown) => value === null || (typeof value === "object" && !Array.isArray(value))
  return frame.runId === runId && frame.stateSeq === cursor && typeof frame.partial === "boolean"
    && agentMessageRunStatuses.some(status => status === frame.status) && typeof frame.cancelRequested === "boolean"
    && (frame.pendingApprovalIds === null ? frame.partial : Array.isArray(frame.pendingApprovalIds) && frame.pendingApprovalIds.every(isDecisionId))
    && isObjectOrNull(frame.pendingUserQuestion) && isObjectOrNull(frame.recovery)
}

export async function readCodevalancheAgentStudioSendStream(
  response: Awaited<ReturnType<CodevalancheAgentProtocolStreamFetch>>,
  input: {
    admissionKey: string
    incidentId?: string
    workspaceId?: string | null
    conversationId?: string | null
    onReceipt: (started: CodevalancheAgentApiResponse, seqs: { terminal?: number; state?: number; decisionVersion?: 1 }) => void | Promise<void>
    onEvent: (event: CodevalancheAgentEvent) => void
    onDecisions?: (frame: SendDecisionFrame) => void
    /** The engine's state after each change past the receipt (`run_state`, P09 P1). */
    onRunState?: (frame: SendRunStateFrame) => void
    onHeartbeat?: (heartbeat: CodevalancheAgentRunStreamHeartbeat) => void
    onProjectsAction?: (change: CodevalancheProjectsActionChange) => void
    onChunk?: () => void
    signal?: AbortSignal
  },
): Promise<CodevalancheAgentStudioSendFinal> {
  let runId: string | undefined
  let cursor = 0
  let decisionSeq: number | undefined
  let receiptStateSeq: number | undefined
  const lost = (error = "stream_run_transport_lost"): CodevalancheAgentStudioSendFinal => ({
    requestId: "req_studio_send_stream", ok: false, runId, error,
  })
  if (!response.ok || response.headers?.get("content-type")?.startsWith("application/json")) {
    // An unreadable body leaves admission uncertain. A deadline must reach
    // the caller so even a voice or queued Send can check its receipt.
    let refusal: unknown
    try {
      refusal = await response.json?.()
    } catch {
      input.signal?.throwIfAborted()
      markLocalFallback("stream.refusal")
    }
    input.signal?.throwIfAborted()
    return isCodevalancheAgentApiResponse(refusal) && !refusal.ok ? refusal : lost()
  }
  const reader = response.body?.getReader()
  if (!reader) return lost("stream_run_missing_body")
  const frames = new CodevalancheAgentProtocolSseProjectionParser(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT)
  const decoder = new TextDecoder()
  const names = agentMessageSse["runs.start"]
  const consume = async (frame: CodevalancheAgentProtocolSseProjectionFrame) => {
    if (frame.kind === "overflow") {
      if (runId && isSendDecisionSseFrame(frame.prefix)) return
      return lost("stream_run_incomplete_projection")
    }
    const decisionFrame = runId && isSendDecisionSseFrame(frame.value)
    if (decisionFrame && (frame.value.length > SEND_DECISION_FRAME_MAX_BYTES
      || new TextEncoder().encode(frame.value).length > SEND_DECISION_FRAME_MAX_BYTES)) return
    const message = parseCodevalancheAgentProtocolSseEvent(frame.value)
    if (!message) {
      if (decisionFrame) return
      if (frame.value.split(/\r?\n/u).every(line => !line.trim() || line.startsWith(":"))) return
      return lost("stream_run_incomplete_projection")
    }
    const { event, data } = message
    if (!runId) {
      if (event !== names.send_receipt || !isCodevalancheAgentApiResponse(data) || !data.ok
        || typeof data.runId !== "string" || !data.runId || data.state?.runId !== data.runId) return lost()
      const envelope = data as CodevalancheAgentApiResponse & Pick<AgentMessageSendFrames["send_receipt"], "stateSeq" | "decisionVersion"> & {
        incidentId?: string
        receipt?: Partial<AgentMessageSendFrames["send_receipt"]["receipt"]>
      }
      if (envelope.receipt?.received !== true || envelope.receipt.runId !== data.runId
        || !input.admissionKey || envelope.receipt.admissionKey !== input.admissionKey
        || !envelope.receipt.workspaceId || !envelope.receipt.conversationId
        || (input.workspaceId && envelope.receipt.workspaceId !== input.workspaceId)
        || (input.conversationId && envelope.receipt.conversationId !== input.conversationId)
        || (input.incidentId && envelope.incidentId !== input.incidentId)) return lost()
      runId = data.runId
      const state = readPositiveEventSeq(envelope.stateSeq)
      if (input.onDecisions && envelope.decisionVersion === 1) decisionSeq = state
      receiptStateSeq = state
      await input.onReceipt(data, {
        terminal: readPositiveEventSeq(envelope.receipt.terminalSeq),
        state,
        decisionVersion: decisionSeq === undefined ? undefined : 1,
      })
      return
    }
    if (event === names.agent_event) {
      if (!isCodevalancheAgentEvent(data) || data.runId !== runId || !Number.isSafeInteger(data.seq)) {
        return lost("stream_run_incomplete_projection")
      }
      if (data.seq <= cursor) return
      if (data.seq !== cursor + 1) return lost("stream_run_incomplete_projection")
      input.onEvent(data)
      cursor = data.seq
    } else if (event === names.run_decisions && decisionSeq !== undefined && cursor > decisionSeq) {
      if (!decisionFrame || !isSendDecisionFrame(data, runId, cursor)) return
      decisionSeq = cursor
      input.onDecisions?.(data)
    } else if (event === names.run_state && receiptStateSeq !== undefined && cursor > receiptStateSeq) {
      if (!decisionFrame || !isSendRunStateFrame(data, runId, cursor)) return
      receiptStateSeq = cursor
      input.onRunState?.(data)
    } else if (event === names.heartbeat && isCodevalancheAgentRunStreamHeartbeat(data) && data.runId === runId) {
      input.onHeartbeat?.(data)
    } else if (event === names.projects_action && isProjectsActionChange(data, runId)) {
      input.onProjectsAction?.(data)
    } else if (event === names.lagged || event === names.error) {
      return lost("stream_run_incomplete_projection")
    } else if (event === names.final_response) {
      const final = data as CodevalancheAgentStudioSendFinal
      if (!isCodevalancheAgentApiResponse(final) || final.runId !== runId || cursor === 0 || final.headSeq !== cursor
        || (final.state ? final.state.runId !== runId : final.ok)) return lost("stream_run_incomplete_projection")
      return final
    }
  }

  try {
    while (true) {
      input.signal?.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      if (chunk.value.length) input.onChunk?.()
      for (let offset = 0; offset < chunk.value.length; offset += CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES) {
        const slice = chunk.value.subarray(offset, offset + CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES)
        for (const frame of frames.push(decoder.decode(slice, { stream: true }))) {
          input.signal?.throwIfAborted()
          const result = await consume(frame)
          if (result) return result
        }
      }
    }
    return lost("stream_run_no_final_response")
  } finally {
    void cancelStream(reader)
    reader.releaseLock()
  }
}

export async function runCodevalancheAgentNextActionsStreamed(
  runId: string,
  input: {
    fetchImpl?: CodevalancheAgentProtocolStreamFetch
    onEvent: (event: CodevalancheAgentEvent) => void
    onDiagnostic?: (diagnostic: CodevalancheAgentProtocolDiagnostic) => void
    /**
     * Liveness frames from the run stream. They carry the server's own elapsed
     * time for the run, which is the only clock a reattachment can trust: a
     * local one restarts at 0 every time the conversation re-adopts the run.
     */
    onHeartbeat?: (heartbeat: CodevalancheAgentRunStreamHeartbeat) => void
    /**
     * Highest event seq this call has handed to `onEvent`. Reported whenever it
     * advances so the caller can reattach FROM that cursor when the stream ends
     * before the run does, instead of replaying a run it has already applied.
     */
    onEventCursor?: (seq: number) => void
    onProjectsAction?: (change: CodevalancheProjectsActionChange) => void
    signal?: AbortSignal
  },
): Promise<CodevalancheAgentApiResponse> {
  const fetchImpl = input.fetchImpl || fetch
  const response = await fetchImpl(agentMessageRoutes["runs.execute.stream"].path(runId), {
    method: agentMessageRoutes["runs.execute.stream"].method,
    headers: { "content-type": "application/json" },
    body: "{}",
    signal: input.signal,
    // The live stream lasts as long as the run; Stop and the caller's signal end it.
    ...CODEVALANCHE_ROUTE_NO_LIMIT,
  })
  if (!response.ok) {
    return {
      requestId: "req_run_stream_failed",
      ok: false,
      runId,
      error: `stream_run_failed_${response.status}`,
    }
  }
  const reader = response.body?.getReader()
  if (!reader) {
    return {
      requestId: "req_run_stream_missing_body",
      ok: false,
      runId,
      error: "stream_run_missing_body",
    }
  }

  const decoder = new TextDecoder()
  const parser = new CodevalancheAgentProtocolSseProjectionParser(
    CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
  )
  let sawAgentEvent = false
  let reportedLag = false
  /**
   * The cursor is the last sequence this call has APPLIED, in an unbroken run
   * from the first one it applied -- NOT the highest sequence it has seen. An
   * event applied over a known gap would carry the cursor past the event the
   * gap hides, and the replay, which skips everything at or below the cursor,
   * would then drop that event for good while reporting success.
   */
  let appliedAnySeq = false
  let lastAppliedSeq = 0
  /**
   * A frame this parser could not deliver (oversized) or one the server told us
   * it dropped (lagged). While it is open, later live events are HELD, not
   * applied: the gap is closed from the durable log first.
   */
  let gapOpen = false
  let gapIncludedOverflow = false
  const heldEvents = new Map<number, CodevalancheAgentEvent>()
  /**
   * Lot G — G1 (TR-04): the highest sequence the stream announced while a gap
   * was open -- held, or not held because the bound was reached. The gap is
   * closed when the cursor has reached it and nothing is still held: coverage,
   * not a flag. (RETIRED: `recoveryImpossible`, set by the 513th held event or
   * by a read that stopped at a hole, and never cleared, so a run whose log
   * later supplied every event still ended "incomplete".)
   */
  let highestHeldSeq = 0
  // With no cursor yet the log may legitimately start above 1, but never
  // beyond the first event the server explicitly said was missing.
  let firstMissingSeq: number | undefined
  /**
   * Lot G — G1 (TR-01): the server said it lagged. From then on it sends no
   * event on this stream (its projection suppresses every later one), only
   * heartbeats carrying the durable head; the window reads the rest itself.
   */
  let serverLagged = false
  /** Lot G — G1 (TR-01): a dropped frame may have been the final response itself. */
  let droppedAnyFrame = false

  /** Apply one event exactly once, in order, and move the cursor with it. */
  const applyEvent = (event: CodevalancheAgentEvent) => {
    if (appliedAnySeq && event.seq <= lastAppliedSeq) return
    appliedAnySeq = true
    lastAppliedSeq = event.seq
    input.onEventCursor?.(lastAppliedSeq)
    input.onEvent(event)
  }

  const deliverLiveEvent = (event: CodevalancheAgentEvent) => {
    sawAgentEvent = true
    if (!gapOpen) {
      applyEvent(event)
      return
    }
    if (event.seq > highestHeldSeq) highestHeldSeq = event.seq // Lot G — G1 (TR-04): announced, held or not
    // Lot G — G1 (TR-04): past the bound the event is not kept; the durable log supplies it.
    if (heldEvents.size >= CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT) return
    heldEvents.set(event.seq, event)
  }

  /** Apply a sorted run of events, stopping at the first hole (a later read may fill it). */
  const applyContiguously = (events: readonly CodevalancheAgentEvent[]) => {
    for (const event of events) {
      if (!appliedAnySeq && firstMissingSeq !== undefined && event.seq > firstMissingSeq) return
      if (appliedAnySeq && event.seq <= lastAppliedSeq) continue
      if (appliedAnySeq && event.seq !== lastAppliedSeq + 1) return // Lot G — G1 (TR-04)
      applyEvent(event)
    }
  }

  // Lot G — G3 (TR-13): `fromCursor` reads only the events after the cursor, as
  // `catchUpFromDurableLog` does -- everything at or below it is skipped anyway.
  // The replay at a stream that ended with no final answer reads the whole run:
  // its answer becomes the run's answer, and callers read its events.
  const replayDurableProjection = async (fromCursor = false, signal?: AbortSignal) => {
    const cursor = fromCursor && appliedAnySeq ? `?afterSeq=${lastAppliedSeq}` : "" // Lot G — G3 (TR-13)
    let restored: CodevalancheAgentApiResponse
    try {
      const response = await fetchImpl(
        `${agentMessageRoutes["runs.events"].path(runId)}${cursor}`,
        { method: agentMessageRoutes["runs.events"].method, cache: "no-store", ...(signal ? { signal } : {}) },
      )
      if (!response.ok || !response.json) {
        if (!signal?.aborted) markLocalFallback("stream.replay")
        return null
      }
      restored = await parseCodevalancheAgentProtocolResponse({ ok: response.ok, json: response.json.bind(response) })
    } catch {
      if (!signal?.aborted) markLocalFallback("stream.replay")
      return null
    }
    if (!restored?.ok || restored.runId !== runId || (restored.events != null && !Array.isArray(restored.events))) {
      if (!signal?.aborted) markLocalFallback("stream.replay")
      return null
    }
    const durable = [...(restored.events ?? [])]
      .filter(isCodevalancheAgentEvent)
      .filter(event => event.runId === runId && Number.isSafeInteger(event.seq) && event.seq > 0)
      .sort((left, right) => left.seq - right.seq)
    applyContiguously(durable)
    // Live events the gap was holding: the durable log may still be behind the
    // stream, so what it did not supply is applied from what was held.
    applyContiguously([...heldEvents.values()].sort((left, right) => left.seq - right.seq))
    // Lot G — G1 (TR-04): a hole the held events filled lets the rest of the log follow.
    applyContiguously(durable)
    for (const seq of [...heldEvents.keys()]) {
      if (appliedAnySeq && seq <= lastAppliedSeq) heldEvents.delete(seq)
    }
    return restored
  }

  /**
   * Replay, then say whether the gap is actually CLOSED. Recovery is only
   * recovery when every held event has been applied and the cursor has reached
   * everything this call observed; otherwise the projection stays explicitly
   * incomplete and the caller must not present the run as finished.
   */
  const recoverFromDurableLog = async (fromCursor = false) => { // Lot G — G3 (TR-13): fromCursor
    const restored = await replayDurableProjection(fromCursor)
    if (!gapOpen && !serverLagged) return { restored, closed: true }
    // After lag the server suppresses live events. An empty hold buffer
    // alone says nothing about the tail if the final log read failed.
    const closed = restored !== null && heldEvents.size === 0 && highestHeldSeq <= lastAppliedSeq // Lot G — G1 (TR-04): coverage
    if (closed) {
      gapOpen = false
      if (gapIncludedOverflow) {
        input.onDiagnostic?.({
          level: "warn",
          code: "sse_projection_replayed_from_durable_log",
          message: "A large streamed event was replayed from the durable run log without stopping the run.",
        })
      }
    } else {
      input.onDiagnostic?.({
        level: "warn",
        code: "sse_projection_recovery_incomplete",
        message: "The durable run log did not close the gap this stream opened; the projection is incomplete.",
      })
    }
    return { restored, closed }
  }

  /**
   * Lot G — G1 (TR-01 🔴): CATCH UP FROM THE RUN'S OWN LOG NOW, NOT AT THE END.
   *
   * A gap used to be closed only by the replay at `final_response`. But the run
   * cannot reach its end while it waits for an approval, and the approval card
   * is raised by the `approval.requested` event itself: held behind the gap, or
   * never sent after a server lag, it never came, and the agent waited for a
   * permission nobody was shown. So the window reads the log after its cursor
   * (`/events?afterSeq=N`, the whole run when nothing was applied yet) at once,
   * applies it in order, and closes the gap when nothing is left missing -- as
   * the watched path catches up after a lag. A read that fails leaves the gap
   * open for the next catch-up or the end, exactly as before.
   */
  const catchUpFromDurableLog = async () => {
    if (!(await replayDurableProjection(true, input.signal))) return
    if (gapOpen && heldEvents.size === 0 && highestHeldSeq <= lastAppliedSeq) { // Lot G — G1 (TR-04): coverage
      gapOpen = false
      if (gapIncludedOverflow) {
        gapIncludedOverflow = false
        input.onDiagnostic?.({
          level: "warn",
          code: "sse_projection_replayed_from_durable_log",
          message: "A large streamed event was replayed from the durable run log without stopping the run.",
        })
      }
    }
  }

  const incompleteProjection = (): CodevalancheAgentApiResponse => ({
    requestId: "req_run_stream_incomplete_projection",
    ok: false,
    runId,
    error: "stream_run_incomplete_projection",
  })

  const consumeFrame = async (
    frame: CodevalancheAgentProtocolSseProjectionFrame,
  ): Promise<CodevalancheAgentApiResponse | null> => {
    if (frame.kind === "overflow") {
      // A frame this parser dropped. Nothing later may be applied over it, and
      // the diagnostic that says it was replayed is emitted when the replay has
      // actually closed the gap -- not here, where it is only a claim.
      gapOpen = true
      gapIncludedOverflow = true
      droppedAnyFrame = true // Lot G — G1 (TR-01)
      await catchUpFromDurableLog() // Lot G — G1 (TR-01)
      return null
    }
    const event = parseCodevalancheAgentProtocolSseEvent(frame.value)
    if (!event) {
      reportMalformedCodevalancheAgentProtocolSseEvent(frame.value, input.onDiagnostic)
      return null
    }
    if (event.event === agentMessageSse["runs.execute.stream"].agent_event) {
      if (!isCodevalancheAgentEvent(event.data)) {
        reportMalformedCodevalancheAgentProtocolSseEvent(frame.value, input.onDiagnostic)
        return null
      }
      deliverLiveEvent(event.data)
      return null
    }
    if (event.event === agentMessageSse["runs.execute.stream"].projects_action) {
      if (isProjectsActionChange(event.data, runId)) input.onProjectsAction?.(event.data)
      return null
    }
    if (event.event === agentMessageSse["runs.execute.stream"].heartbeat) {
      // A liveness frame. It carries no run state, so it must never be counted
      // as an agent event -- an early stream end after nothing but heartbeats
      // still means "the stream saw nothing", and the caller must reattach.
      if (!isCodevalancheAgentRunStreamHeartbeat(event.data) || event.data.runId !== runId) {
        reportMalformedCodevalancheAgentProtocolSseEvent(frame.value, input.onDiagnostic)
        return null
      }
      input.onHeartbeat?.(event.data)
      // Lot G — G1 (TR-01): after a lag the server sends no events, and a gap
      // may still be open; the heartbeat's durable head says whether the log
      // holds events this window has not applied, and they are read now.
      if ((serverLagged || gapOpen) && event.data.headSeq > (appliedAnySeq ? lastAppliedSeq : 0)) {
        highestHeldSeq = Math.max(highestHeldSeq, event.data.headSeq)
        gapOpen = true
        await catchUpFromDurableLog()
      }
      return null
    }
    if (event.event === agentMessageSse["runs.execute.stream"].lagged) {
      gapOpen = true
      if (!isCodevalancheAgentProtocolLagged(event.data) || event.data.runId !== runId) {
        reportMalformedCodevalancheAgentProtocolSseEvent(frame.value, input.onDiagnostic)
        return null
      }
      firstMissingSeq = Math.min(firstMissingSeq ?? event.data.fromSeq, event.data.fromSeq)
      highestHeldSeq = Math.max(highestHeldSeq, event.data.toSeq)
      if (!reportedLag) {
        reportedLag = true
        input.onDiagnostic?.({
          level: "warn",
          code: "sse_projection_lagged",
          message: "The bounded live projection lagged; Codevalanche will replay the durable run log.",
        })
      }
      serverLagged = true // Lot G — G1 (TR-01)
      await catchUpFromDurableLog()
      return null
    }
    if (event.event === agentMessageSse["runs.execute.stream"].final_response) {
      if (!isCodevalancheAgentApiResponse(event.data)) {
        reportMalformedCodevalancheAgentProtocolSseEvent(frame.value, input.onDiagnostic)
        return null
      }
      // Lot G — G1 (TR-01): after a lag the tail since the last catch-up was never sent live.
      const recovery = gapOpen || serverLagged ? await recoverFromDurableLog(true) : null // Lot G — G3 (TR-13): from the cursor
      // A run whose projection still has a hole is NOT a finished run.
      if (event.data.ok && recovery && !recovery.closed) return incompleteProjection()
      return event.data
    }
    if (event.event === agentMessageSse["runs.execute.stream"].error) {
      if (gapOpen || serverLagged) await recoverFromDurableLog(true) // Lot G — G1 (TR-01); G3 (TR-13): from the cursor
      return {
        requestId: "req_run_stream_error",
        ok: false,
        runId,
        error: readCodevalancheAgentProtocolStreamMessage(event.data) || "stream_run_error",
      }
    }
    return null
  }

  try {
    while (true) {
      const read = await reader.read()
      if (read.done) break
      for (let offset = 0; offset < read.value.byteLength; offset += CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES) {
        const slice = read.value.subarray(offset, offset + CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES)
        const frames = parser.push(decoder.decode(slice, { stream: true }))
        for (const frame of frames) {
          const terminal = await consumeFrame(frame)
          if (terminal) return terminal
        }
      }
    }

    const trailingFrames = [...parser.push(decoder.decode()), ...parser.finish()]
    for (const frame of trailingFrames) {
      const terminal = await consumeFrame(frame)
      if (terminal) return terminal
    }

    if (gapOpen || sawAgentEvent || droppedAnyFrame || serverLagged) { // Lot G — G1 (TR-01)
      const { restored, closed } = await recoverFromDurableLog()
      if (!closed) return incompleteProjection()
      if (restored?.ok && restored.runId && restored.state) return restored
    }

    return {
      requestId: "req_run_stream_no_final_response",
      ok: false,
      runId,
      error: "stream_run_no_final_response",
    }
  } finally {
    void cancelStream(reader)
    reader.releaseLock()
  }
}

/**
 * Lot C — C7 (RC-5): why a live observation of a run ended, which is all the
 * caller needs to decide what to do next.
 *
 *  - `settled`: the server read the run's terminal event. Read the run once more
 *    for its final state; do not attach again.
 *  - `renew`: the attachment lasted as long as one may. Attach again from the cursor.
 *  - `lagged`: the server could not hand over every event (a burst, or a frame
 *    too large to parse here). Catch up with a cursor read, then attach again.
 *  - `closed`: the stream ended without saying why (a restart, a proxy).
 *  - `unavailable`: no stream could be attached (refused, missing, no body).
 *  - `aborted`: the caller let go.
 */
export type CodevalancheAgentRunObservationOutcome =
  | Readonly<{ kind: "settled" | "renew" }>
  | AgentObservationConnectionOutcome

type AgentObservationConnectionOutcome =
  | Readonly<{ kind: "lagged" | "closed" | "aborted" }>
  | Readonly<{ kind: "unavailable"; status: number | null }>

/**
 * Lot C — C7 (RC-5): attach to a run's live events WITHOUT driving it.
 *
 * `GET .../events/stream?afterSeq=N` carries the same frames as the run's own
 * stream (`agent_event`, `lagged`, the heartbeat) from the cursor on, and ends
 * with `observe_end`. Events are handed over as they arrive, in the order the
 * server sent them; ordering, dedupe and gap handling belong to the caller,
 * which owns the cursor.
 */
export async function observeCodevalancheAgentRunStream(
  runId: string,
  input: {
    afterSeq: number
    fetchImpl?: CodevalancheAgentProtocolStreamFetch
    onEvent: (event: CodevalancheAgentEvent) => void
    onHeartbeat?: (heartbeat: CodevalancheAgentRunStreamHeartbeat) => void
    onProjectsAction?: (change: CodevalancheProjectsActionChange) => void
    signal?: AbortSignal
  },
): Promise<CodevalancheAgentRunObservationOutcome> {
  const route = agentMessageRoutes["runs.observe"]
  const path = `${route.path(runId)}?afterSeq=${Math.max(0, Math.trunc(input.afterSeq))}`
  return readAgentObservationStream<CodevalancheAgentRunObservationOutcome>(path, route.method, input, event => {
    if (event.event === agentMessageSse["runs.observe"].agent_event) {
      if (isCodevalancheAgentEvent(event.data) && event.data.runId === runId) input.onEvent(event.data)
      return null
    }
    if (event.event === agentMessageSse["runs.observe"].projects_action) {
      if (isProjectsActionChange(event.data, runId)) input.onProjectsAction?.(event.data)
      return null
    }
    if (event.event === agentMessageSse["runs.observe"].heartbeat) {
      if (isCodevalancheAgentRunStreamHeartbeat(event.data) && event.data.runId === runId) input.onHeartbeat?.(event.data)
      return null
    }
    if (event.event === agentMessageSse["runs.observe"].lagged) return { kind: "lagged" }
    if (event.event === agentMessageSse["runs.observe"].observe_end) {
      const reason = (event.data as { reason?: unknown } | null)?.reason
      return { kind: reason === "settled" ? "settled" : "renew" }
    }
    if (event.event === agentMessageSse["runs.observe"].error) return { kind: "closed" }
    return null
  })
}

/** Observe the authorized cross-run view. Every connection first confirms a complete image. */
export function observeCodevalancheAgentRunningWorkStream(input: {
  after?: Readonly<{ epoch: string; seq: number }>
  fetchImpl?: CodevalancheAgentProtocolStreamFetch
  onFrame: (frame: CodevalancheRunningWorkObservationFrame) => "accepted" | "resnapshot"
  signal: AbortSignal
}): Promise<AgentObservationConnectionOutcome> {
  const { path, method } = codevalancheAgentLiveRunningWorkRequests.GET()
  const query = input.after ? `?${new URLSearchParams({ afterEpoch: input.after.epoch, afterSeq: String(input.after.seq) })}` : ""
  return readAgentObservationStream<AgentObservationConnectionOutcome>(path + query, method, { ...input, strict: true }, event => {
    if (event.event === "heartbeat") return null
    if (event.event !== "snapshot" && event.event !== "delta") return { kind: "lagged" }
    const frame = readRunningWorkObservationFrame(event.event, event.data)
    return frame && input.onFrame(frame) !== "resnapshot" ? null : { kind: "lagged" }
  })
}

function readRunningWorkObservationFrame(kind: string, value: unknown): CodevalancheRunningWorkObservationFrame | null {
  if (!value || typeof value !== "object") return null
  const frame = value as CodevalancheRunningWorkObservationFrame
  if (frame.kind !== kind || typeof frame.epoch !== "string" || !frame.epoch || frame.epoch.length > 128
    || !Number.isSafeInteger(frame.seq) || frame.seq < 0) return null
  const hasRows = (rows: unknown): boolean => Array.isArray(rows) && rows.every(row =>
    row && typeof row.runId === "string" && row.runId.length > 0 && typeof row.status === "string"
    && (row.liveness === "live" || row.liveness === "stale") && (row.origin === "conversation" || row.origin === "automation"))
  if (frame.kind === "snapshot") return Number.isFinite(frame.serverNowMs) && hasRows(frame.rows) ? frame : null
  return hasRows(frame.changed) && Array.isArray(frame.deleted) && frame.deleted.every(id => typeof id === "string")
    && (frame.runOrder === undefined || (Array.isArray(frame.runOrder) && frame.runOrder.every(id => typeof id === "string")))
    ? frame : null
}

async function readAgentObservationStream<Outcome>(
  path: string,
  method: "GET",
  input: { signal?: AbortSignal; fetchImpl?: CodevalancheAgentProtocolStreamFetch; strict?: boolean },
  onEvent: (event: NonNullable<ReturnType<typeof parseCodevalancheAgentProtocolSseEvent>>) => Outcome | null,
): Promise<Outcome | AgentObservationConnectionOutcome> {
  const decoder = new TextDecoder()
  const parser = new CodevalancheAgentProtocolSseProjectionParser(
    CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
  )
  const deadline = createCodevalancheAgentStreamDeadline(input.signal)
  const consume = (frame: CodevalancheAgentProtocolSseProjectionFrame): Outcome | AgentObservationConnectionOutcome | null => {
    // A callback can retire this visit while the same chunk still holds frames.
    deadline.signal.throwIfAborted()
    if (frame.kind === "overflow") return { kind: "lagged" }
    const event = parseCodevalancheAgentProtocolSseEvent(frame.value)
    if (event) return onEvent(event)
    return input.strict && frame.value.startsWith("event:") ? { kind: "lagged" } : null
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let cancelled: Promise<void | undefined> | undefined
  const cancelReader = () => {
    if (reader) cancelled ??= cancelStream(reader)
  }
  deadline.signal.addEventListener("abort", cancelReader, { once: true })
  try {
    deadline.renewIdle()
    deadline.signal.throwIfAborted()
    const fetchImpl = input.fetchImpl ?? fetchWatchedRun
    const response = await fetchImpl(path, { method, cache: "no-store", signal: deadline.signal, ...CODEVALANCHE_ROUTE_NO_LIMIT })
    const status = typeof response.status === "number" ? response.status : null
    if (deadline.signal.aborted || !response.ok) {
      // No reader owns this body. Even a throwing or stalled cancel must preserve the outcome.
      if (response.body) void cancelStream(response.body)
      deadline.signal.throwIfAborted()
      return { kind: "unavailable", status }
    }
    reader = response.body?.getReader()
    if (!reader) return { kind: "unavailable", status }

    while (true) {
      const read = await reader.read()
      deadline.signal.throwIfAborted()
      if (read.done) break
      if (read.value.byteLength > 0) deadline.renewIdle()
      for (let offset = 0; offset < read.value.byteLength; offset += CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES) {
        const slice = read.value.subarray(offset, offset + CODEVALANCHE_AGENT_PROTOCOL_DECODE_SLICE_BYTES)
        for (const frame of parser.push(decoder.decode(slice, { stream: true }))) {
          const outcome = consume(frame)
          if (outcome) return outcome
        }
      }
    }
    for (const frame of [...parser.push(decoder.decode()), ...parser.finish()]) {
      const outcome = consume(frame)
      if (outcome) return outcome
    }
  } catch {
    if (input.signal?.aborted) return { kind: "aborted" }
    if (!deadline.signal.aborted) markLocalFallback("stream.observe")
    return reader ? { kind: "closed" } : { kind: "unavailable", status: null }
  } finally {
    deadline.settle()
    deadline.signal.removeEventListener("abort", cancelReader)
    cancelReader()
    reader?.releaseLock()
    if (input.strict) await cancelled
  }
  return input.signal?.aborted ? { kind: "aborted" } : { kind: "closed" }
}

type CodevalancheAgentProtocolSseProjectionFrame =
  | Readonly<{ kind: "frame"; value: string }>
  | Readonly<{ kind: "overflow"; prefix: string }>

function isSendDecisionSseFrame(value: string) {
  // `run_state` (P09 P1) shares the decision frames' bound and is skipped, not fatal, past it.
  return /^event: run_(?:decisions|state)\r?\n/u.test(value)
}

class CodevalancheAgentProtocolSseProjectionParser {
  private frame = ""
  private discarding = false
  private delimiterTail = ""
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  push(text: string): CodevalancheAgentProtocolSseProjectionFrame[] {
    const frames: CodevalancheAgentProtocolSseProjectionFrame[] = []
    let remaining = text
    while (remaining.length > 0) {
      if (this.discarding) {
        const candidate = this.delimiterTail + remaining
        const delimiter = findCodevalancheAgentProtocolSseDelimiter(candidate)
        if (!delimiter) {
          this.delimiterTail = candidate.slice(-3)
          return frames
        }
        this.discarding = false
        this.delimiterTail = ""
        remaining = candidate.slice(delimiter.index + delimiter.length)
        continue
      }

      const candidate = this.frame + remaining
      const delimiter = findCodevalancheAgentProtocolSseDelimiter(candidate)
      if (delimiter) {
        const value = candidate.slice(0, delimiter.index)
        frames.push(value.length > this.limit ? { kind: "overflow", prefix: value.slice(0, 32) } : { kind: "frame", value })
        this.frame = ""
        remaining = candidate.slice(delimiter.index + delimiter.length)
        continue
      }
      if (candidate.length <= this.limit) {
        this.frame = candidate
        return frames
      }

      frames.push({ kind: "overflow", prefix: candidate.slice(0, 32) })
      this.frame = ""
      this.discarding = true
      this.delimiterTail = candidate.slice(-3)
      return frames
    }
    return frames
  }

  finish(): CodevalancheAgentProtocolSseProjectionFrame[] {
    if (this.discarding) {
      this.discarding = false
      this.delimiterTail = ""
      return []
    }
    const value = this.frame
    this.frame = ""
    return value.trim() ? [{ kind: "frame", value }] : []
  }
}

function findCodevalancheAgentProtocolSseDelimiter(value: string): Readonly<{ index: number; length: number }> | null {
  const match = /\r?\n\r?\n/u.exec(value)
  return match ? { index: match.index, length: match[0].length } : null
}

function reportMalformedCodevalancheAgentProtocolSseEvent(
  chunk: string,
  onDiagnostic: ((diagnostic: CodevalancheAgentProtocolDiagnostic) => void) | undefined,
) {
  if (!chunk.trim()) return
  onDiagnostic?.({
    level: "warn",
    code: "malformed_sse_event",
    message: "Ignored malformed SSE event in streamed run.",
  })
}
