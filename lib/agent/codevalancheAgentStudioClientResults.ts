import {
  getCodevalancheAgentRunEvents,
  getCodevalancheAgentRunEventsSince, // Lot G — G3 (TR-13)
  type CodevalancheAgentApiResponse,
  type CodevalancheAgentEvent,
  type CodevalancheAgentProtocolFetch,
  type requestCodevalancheAgentRunCancel,
} from "./codevalancheAgentProtocolClient.ts"
import type { CodevalancheRecoveryReport } from "../codevalanche/workspace/recoveryReport.ts"
import type { CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { readCodevalancheAgentFailureClassKey } from "./codevalancheAgentErrorPresentation.ts"
import type { CodevalancheSubscriptionQuotaCheckpointProjection } from "../ai/subscriptionQuota.ts"
// P09 P9: the blank run state only; the run-state reducer stays out of the screen bundle (engine + table test only).
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "./codevalancheAgentRunStateHelpers.ts"
import {
  buildCodevalancheAgentStudioProjection,
  type CodevalancheAgentStudioProjection,
} from "./codevalancheAgentStudioProjection.ts"
// Lot G — G3 (TR-13)
import {
  appendCodevalancheAgentStudioRunLedgerEvents,
  type CodevalancheAgentStudioRunEventLedger,
} from "./codevalancheAgentStudioRunLedger.ts"

export type CodevalancheAgentStudioClientResult = {
  ok: boolean
  projection: CodevalancheAgentStudioProjection
  runId: string | null
  quotaCheckpoint?: CodevalancheSubscriptionQuotaCheckpointProjection | null
  recoveryReport?: CodevalancheRecoveryReport | null
  error?: string
  /** n10-NATIV T6: the run that holds the conversation when the start was refused as busy. */
  holdingRunId?: string
  /** Stop and queue pause are distinct effects; preserve the latter's result. */
  queuePause?: Awaited<ReturnType<typeof requestCodevalancheAgentRunCancel>>["queuePause"]
  /**
   * Lot G — G1 (TR-03 🔴): the CONNECTION to a run that exists was lost -- the
   * background service restarting or crashing mid-run. That says nothing about
   * the run: the projection carries its id and no status of its own (never an
   * invented `failed`), and the caller follows the run to its real end.
   */
  transportLost?: boolean
  /**
   * N28: the run is paused on its usage limit and the resume this read asked
   * for was refused by name (`workspace_subscription_quota_*`): the pause's
   * protection data is missing or damaged, or another hand holds it. The
   * projection is the run's own, read just before
   * (`buildQuotaPauseRefusedStudioClientResult`).
   */
  quotaPauseRefusal?: string
}

// Lot G — G1 (TR-03 🔴)
/**
 * Answers of the run stream that are about the CONNECTION, not the run: it
 * dropped (`stream_run_transport_lost`), it ended with nothing and the run's log
 * could not be read, it had no body, or the service could not serve it (5xx),
 * timed out (408) or asked to slow down (429). A refusal of the run itself (401,
 * 403, 404...) and the server's own `error` frame stay what they were.
 *
 * Lot fidelity F-C (9 Oct 2026): `stream_run_incomplete_projection` too -- the
 * stream left a hole in the run's events that the run's log could not close
 * (`codevalancheAgentProtocolStreamClient.ts`). That says what THIS window
 * could not read, nothing about the run. RETIRED HERE: reading it as the run's
 * failure -- the window stopped following, put the prompt back in the box while
 * the run went on, and a second Send started a second run.
 */
export function isCodevalancheAgentStudioStreamTransportFailure(error: string | null | undefined): boolean {
  if (!error) return false
  return error === "stream_run_transport_lost"
    || error === "stream_run_no_final_response"
    || error === "stream_run_missing_body"
    || error === "stream_run_incomplete_projection"
    || /^stream_run_failed_(?:5\d\d|408|429)$/u.test(error)
}

// Lot G — G1 (TR-03 🔴)
/** The run exists and nothing is known about how it is doing: its id, no status. */
export function buildTransportLostStudioClientResult(runId: string, error: string): CodevalancheAgentStudioClientResult {
  return {
    ok: false,
    runId,
    transportLost: true,
    projection: buildCodevalancheAgentStudioProjection({
      state: { ...createEmptyCodevalancheAgentRunState(), runId },
    }),
    error,
  }
}

export async function buildStudioClientResultFromResponse(
  response: CodevalancheAgentApiResponse,
  fetchImpl: CodevalancheAgentProtocolFetch,
  replay?: { runId: string; onEvents: (events: readonly CodevalancheAgentEvent[]) => void },
  acceptRead?: (answer: CodevalancheAgentApiResponse) => boolean,
): Promise<CodevalancheAgentStudioClientResult> {
  const publishEvents = (projection: CodevalancheAgentStudioProjection, eventsResponse: CodevalancheAgentApiResponse) => {
    if (replay && eventsResponse.ok && response.runId === replay.runId && projection.runId === replay.runId) {
      replay.onEvents(eventsResponse.events || [])
    }
  }
  if (response.quotaCheckpoint && response.runId) {
    const eventsResponse = await getCodevalancheAgentRunEvents(response.runId, fetchImpl)
    if (acceptRead && !acceptRead(eventsResponse)) return buildTransportLostStudioClientResult(response.runId, "desktop_agent_run_scope_mismatch")
    const state = eventsResponse.state || response.state
    if (state) {
      const projection = buildCodevalancheAgentStudioProjection({ state, events: eventsResponse.events || [] })
      publishEvents(projection, eventsResponse)
      return {
        ok: false,
        runId: response.runId,
        projection,
        quotaCheckpoint: response.quotaCheckpoint,
        error: response.error || "subscription_quota_exhausted",
      }
    }
  }
  if (!response.ok || !response.runId || !response.state) {
    return buildFailedStudioClientResult(response)
  }
  const eventsResponse = await getCodevalancheAgentRunEvents(response.runId, fetchImpl)
  if (acceptRead && !acceptRead(eventsResponse)) return buildTransportLostStudioClientResult(response.runId, "desktop_agent_run_scope_mismatch")
  const projection = buildCodevalancheAgentStudioProjection({
    state: eventsResponse.state || response.state,
    events: eventsResponse.events || [],
  })
  publishEvents(projection, eventsResponse)
  return {
    ok: true,
    runId: response.runId,
    projection,
  }
}

// Lot G — G3 (TR-13)
/**
 * The end of a run this window drove, read from the events it already holds.
 *
 * `buildStudioClientResultFromResponse` read the WHOLE run here (its state and
 * every event, sanitized and serialized in full) while the turn waited to
 * settle. The ledger already holds the run's events up to its cursor, so one
 * cursor read (`/events?afterSeq=N`) brings the state and only what came after,
 * and the projection is built from that state and the whole ledger -- the same
 * inputs the whole read gave it.
 *
 * Still the whole read, as before: a quota pause (`quotaCheckpoint`), an answer
 * that is not the run's own success, a ledger of another run or one that holds
 * nothing yet (no first read landed: a caller without `onProjection`), and a
 * cursor answer that does not extend the ledger (a hole). A cursor read that fails
 * keeps the old fallback -- the final answer's own state -- with the events
 * already held instead of none.
 */
export async function buildStudioClientResultFromLedger(
  response: CodevalancheAgentApiResponse,
  ledger: CodevalancheAgentStudioRunEventLedger,
  fetchImpl: CodevalancheAgentProtocolFetch,
): Promise<CodevalancheAgentStudioClientResult> {
  const runId = response.runId
  if (response.quotaCheckpoint || !response.ok || !runId || !response.state || runId !== ledger.runId || ledger.events.length === 0) {
    return buildStudioClientResultFromResponse(response, fetchImpl)
  }
  const eventsResponse = await getCodevalancheAgentRunEventsSince(runId, ledger.events.length, fetchImpl)
  if (!eventsResponse.ok || !eventsResponse.state) {
    return {
      ok: true,
      runId,
      projection: buildCodevalancheAgentStudioProjection({ state: response.state, events: ledger.events }),
    }
  }
  const { gap } = appendCodevalancheAgentStudioRunLedgerEvents(ledger, eventsResponse.events || [])
  if (gap) return buildStudioClientResultFromResponse(response, fetchImpl)
  return {
    ok: true,
    runId,
    projection: buildCodevalancheAgentStudioProjection({ state: eventsResponse.state, events: ledger.events }),
  }
}

/**
 * N28, 13 Oct 2026: A PAUSED RUN WHOSE RESUME WAS REFUSED IS SHOWN, NOT DROPPED.
 *
 * The restore of a run paused on its usage limit asks for the resume
 * (`POST .../run`). When the pause cannot be proven -- its key gone, its
 * records damaged -- the server refuses by name and, by design (N23), leaves
 * the run as it is: putting the original data back is what lets it resume.
 * That refusal arrives as a 500 with the code and no run, and was turned into a
 * failure with no run id, which the Studio drops: the conversation reopened
 * blank. This answers with the run's own history, read just before, and the
 * refusal:
 *
 *   - damaged, or not resumable: drawn as the failure it is to the person --
 *     `failed`, the code as its reason, the sentence N25 gave it ("...will not
 *     be resent automatically. Send a new message to continue."). Only on
 *     screen: the journal is not written, the stored run id is kept, and a
 *     later open asks again (the data put back, the run resumes);
 *   - busy (another hand is resuming it): the run as it is.
 *
 * Any other answer is not this and keeps its old path.
 */
export function buildQuotaPauseRefusedStudioClientResult(input: {
  response: CodevalancheAgentApiResponse
  runId: string
  state: CodevalancheAgentRunState
  events: readonly CodevalancheAgentEvent[]
}): CodevalancheAgentStudioClientResult | null {
  const { response } = input
  if (response.ok || response.quotaCheckpoint || (response.runId && response.runId !== input.runId)) return null
  const refusal = /^workspace_subscription_quota_[a-z0-9_]*[a-z0-9]/u.exec(String(response.error || ""))?.[0]
  const key = refusal ? readCodevalancheAgentFailureClassKey(refusal) : null
  if (!refusal || !key?.startsWith("studio.runStatus.failureQuotaPause")) return null
  const state: CodevalancheAgentRunState = key === "studio.runStatus.failureQuotaPauseBusy"
    ? input.state
    : { ...input.state, status: "failed", failedReason: refusal }
  return {
    ok: false,
    runId: input.runId,
    projection: buildCodevalancheAgentStudioProjection({ state, events: [...input.events] }),
    error: refusal,
    quotaPauseRefusal: refusal,
  }
}

export function buildFailedStudioClientResult(
  response: CodevalancheAgentApiResponse,
  fallbackProjection?: CodevalancheAgentStudioProjection,
): CodevalancheAgentStudioClientResult {
  return {
    ok: false,
    runId: response.runId || fallbackProjection?.runId || null,
    projection: fallbackProjection || buildCodevalancheAgentStudioProjection({
      state: {
        ...createEmptyCodevalancheAgentRunState(),
        runId: response.runId || null,
        status: "failed",
        failedReason: response.error || "agent_protocol_failed",
      },
    }),
    quotaCheckpoint: response.quotaCheckpoint || null,
    error: response.error || "agent_protocol_failed",
    ...(typeof response.holdingRunId === "string" && response.holdingRunId.trim() ? { holdingRunId: response.holdingRunId.trim() } : {}),
  }
}
