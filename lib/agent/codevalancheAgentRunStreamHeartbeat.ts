/**
 * Liveness frames for the run POST stream.
 *
 * Measured on 0.2.6487 (5c0ef1a4d), the run stream writes ONLY when the durable
 * event log grows: `app/api/codevalanche-desktop/agent/runs/[runId]/run/stream/route.ts`
 * polls the store every 50 ms and enqueues nothing when nothing new arrived. A
 * local model that thinks in silence therefore produces a stream that is byte-
 * for-byte idle for minutes -- run_340 on 2026-09-04 went silent, the stream
 * ended, and the conversation kept showing "Running desktop agent" on a local
 * clock while an approval waited on the server (D42, the D9/D12 family).
 *
 * A heartbeat is the smallest honest fix for the transport half of that: a
 * frame the run stream emits on a fixed cadence whether or not the child said
 * anything, so an idle connection is never mistaken for a dead one, and so the
 * client can read the run's elapsed time FROM THE SERVER instead of from a
 * local clock that a reattachment resets to zero.
 *
 * Everything here is pure so both ends -- route and client -- agree on the
 * frame without either owning a timer.
 */

export const CODEVALANCHE_AGENT_RUN_STREAM_HEARTBEAT_SSE_EVENT = "heartbeat"

export type CodevalancheAgentRunStreamHeartbeat = {
  readonly runId: string
  /** Server wall clock when the frame was written. */
  readonly ts: string
  /** ISO timestamp of the run's `run.started` event, when one exists. */
  readonly startedAt: string | null
  /**
   * Server-derived age of the run in milliseconds, or null when the run has
   * not started yet. This is the number the live row must show: a local clock
   * restarts at 0 on every reattachment, this one does not.
   */
  readonly elapsedMs: number | null
  /** Highest event seq the server has durably recorded for this run. */
  readonly headSeq: number
}



export function isCodevalancheAgentRunStreamHeartbeat(
  value: unknown,
): value is CodevalancheAgentRunStreamHeartbeat {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.runId !== "string" || !candidate.runId.trim()) return false
  if (typeof candidate.ts !== "string" || !candidate.ts.trim()) return false
  if (candidate.startedAt !== null && typeof candidate.startedAt !== "string") return false
  if (candidate.elapsedMs !== null && typeof candidate.elapsedMs !== "number") return false
  if (typeof candidate.elapsedMs === "number" && !Number.isFinite(candidate.elapsedMs)) return false
  if (typeof candidate.headSeq !== "number" || !Number.isFinite(candidate.headSeq)) return false
  return true
}
