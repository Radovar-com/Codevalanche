import type { CodevalancheComputerUseRequestEnvelope } from "./codevalancheDesktopComputerUseProtocol.ts"
import { createLogger } from "../observability/logger.ts"

/**
 * One bounded, secret-free line per Computer Use event (CU-9): sessions,
 * approvals, refusals and per-session action counts. Never typed text, keys,
 * coordinates or window titles.
 */
export type CodevalancheComputerUseLogSink = (
  event: string,
  fields: Readonly<Record<string, string | number | boolean | null>>,
) => void

const computerUseLogger = createLogger("computer-use")

const defaultComputerUseLogSink: CodevalancheComputerUseLogSink = (event, fields) => {
  computerUseLogger.info({ event, ...fields }, event)
}

/** At most this many refusal lines per run; the rest are counted. */
const COMPUTER_USE_REFUSAL_LOG_LIMIT = 20

/** The runtime's bounded event log: per-run action counts and a refusal budget. */
export function createComputerUseRunLog(log: CodevalancheComputerUseLogSink | undefined) {
  const logSink = log ?? defaultComputerUseLogSink
  const logEvent = (event: string, fields: Record<string, string | number | boolean | null> = {}) => {
    try {
      logSink(event, fields)
    } catch {
      // Logging must never become the failure it exists to explain.
    }
  }
  /** Per-run action counts and refusal budget, for the bounded log. */
  const runStats = new Map<string, { actions: Map<string, number>; refusals: number; refusalsNotLogged: number }>()
  const statsFor = (runId: string) => {
    let stats = runStats.get(runId)
    if (!stats) {
      stats = { actions: new Map(), refusals: 0, refusalsNotLogged: 0 }
      runStats.set(runId, stats)
      while (runStats.size > 64) {
        const oldest = runStats.keys().next().value
        if (typeof oldest !== "string") break
        runStats.delete(oldest)
      }
    }
    return stats
  }
  const countRequest = (runId: string, request: CodevalancheComputerUseRequestEnvelope["request"]) => {
    const kind = request.type === "act" && Array.isArray(request.actions)
      ? String((request.actions[0] as { type?: unknown } | undefined)?.type ?? "act")
      : request.type
    const stats = statsFor(runId)
    stats.actions.set(kind, (stats.actions.get(kind) ?? 0) + 1)
  }
  const flushRunStats = (runId: string, event: string, fields: Record<string, string | number | boolean | null>) => {
    const stats = runStats.get(runId)
    const counts: Record<string, number> = {}
    for (const [kind, count] of stats?.actions ?? []) counts[`count_${kind.replace(/[^a-z_]/gu, "")}`] = count
    logEvent(event, {
      runId,
      ...fields,
      ...counts,
      refusals: stats?.refusals ?? 0,
      refusalsNotLogged: stats?.refusalsNotLogged ?? 0,
    })
    runStats.delete(runId)
  }
  const logRefusal = (runId: string, requestType: string, code: string) => {
    const stats = statsFor(runId)
    stats.refusals += 1
    if (stats.refusals > COMPUTER_USE_REFUSAL_LOG_LIMIT) {
      stats.refusalsNotLogged += 1
      return
    }
    logEvent("computer_use.refused", { runId, request: requestType, code })
  }
  const hasRunStats = (runId: string) => runStats.has(runId)
  return { logEvent, countRequest, flushRunStats, logRefusal, hasRunStats }
}
