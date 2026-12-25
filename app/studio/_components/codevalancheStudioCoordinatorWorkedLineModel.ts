import { formatCodevalancheDuration } from "../../../lib/localization/codevalancheDisplayFormat.ts"

type WorkerStatus = "verified" | "reported" | "stopped" | "waiting" | "working" | "failed"
/** The part of the engine's `missionResult` the line reads (`work` is absent on an older engine). */
export type CoordinatorWorkedLineSource = {
  counts?: Partial<Record<WorkerStatus, number>> | null
  workers?: readonly { status?: WorkerStatus | string }[] | null
  /** `workedMs`: the time at least one agent worked, without the pauses between rounds (absent on an older engine). */
  work?: { startedAtMs: number | null; endedAtMs: number | null; workedMs?: number | null } | null
}

/**
 * Plan in chat 5.4 (Maintainer, 8 Dec 2026: a plain line, no arrow, no box): what the Coordinator's conversation says
 * once the mission's work has ended, "Worked for 14m · Agents: 3". `durationMs` is null when the engine kept no
 * time for the work: the line then says the agents only, never a guessed duration.
 */
export type CoordinatorWorkedLine = { durationMs: number | null; agents: number }

export function buildCodevalancheStudioCoordinatorWorkedLine(result: CoordinatorWorkedLineSource | null | undefined): CoordinatorWorkedLine | null {
  const workers = result?.workers ?? []
  if (!result?.work || workers.length === 0) return null
  if ((result.counts?.working ?? 0) > 0 || (result.counts?.waiting ?? 0) > 0) return null
  if (workers.some(worker => worker.status === "working" || worker.status === "waiting")) return null
  const { startedAtMs, endedAtMs, workedMs } = result.work
  const durationMs = typeof workedMs === "number" ? workedMs : typeof startedAtMs === "number" && typeof endedAtMs === "number" && endedAtMs >= startedAtMs ? endedAtMs - startedAtMs : null
  return { durationMs, agents: workers.length }
}

/** A mission's length in whole minutes ("14m", "1h 5m"); under a minute, its seconds. */
export function formatCodevalancheMissionDuration(durationMs: number, locale?: string): string {
  return durationMs >= 60_000 ? formatCodevalancheDuration(Math.round(durationMs / 60_000) * 60_000, { omitZeroTail: true, locale }) : formatCodevalancheDuration(durationMs, { locale })
}
