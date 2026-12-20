/**
 * ONE ROUTE REFRESH PER SETTLED RUN (lane L2-A, round 6 — product probe flow 2,
 * main fbd8c57ab; the owner's rule: a run's end produces ONE relevant
 * invalidation).
 *
 * What the probe measured: Allow once executed exactly once and the answer
 * was shown, then the page performed TWO same-URL navigations 45 ms apart.
 * What the diagnostic build showed asked for them, at the end of the same run:
 *
 *   - the run's lifecycle, once the answer it had shown was saved
 *     (`routerRefresh`, through the 400 ms coalescer), and
 *   - the goal-evidence refresh the lifecycle starts at every run end, which
 *     called `router.refresh()` itself, outside the coalescer, whenever the
 *     conversation had NO active goal — the one case in which refreshing goal
 *     evidence changes nothing on screen.
 *
 * The coalescer merges by TIME (a leading refresh, then one trailing refresh
 * per window), so two requesters that do not share it, or that miss each
 * other's window, each navigate. This gate merges by the RUN: the first
 * request for a settled run id refreshes; every later one for that run is
 * already answered. The projection poll's refresh for a run it only watches
 * goes through the same gate, so a run nobody else settles still gets its one.
 *
 * WHEN THE ANSWER IS ALREADY ON SCREEN. A mounted conversation shows the
 * answer from the run's live events; the refresh then only reconciles the
 * rest of the page (the saved copy of the turn, the conversation list, the
 * title). It is scheduled a moment later instead of landing in the same frame
 * as the answer, so the transcript never depends on it and the whole Studio is
 * not re-rendered while the answer is being painted.
 */

export const AGENT_CHAT_SETTLED_RUN_REFRESH_AFTER_LIVE_ANSWER_MS = 1_200
const AGENT_CHAT_SETTLED_RUN_REFRESH_MEMORY = 256

type AgentChatSettledRunRefreshOptions = {
  /** The transcript already shows this run's answer from its live events. */
  answerOnScreen?: boolean
}

type AgentChatSettledRunRefreshOutcome = "refreshed" | "scheduled" | "already_refreshed"

export type AgentChatSettledRunRefresh = {
  /**
   * A run settled and something on the page wants the route refetched for it.
   * Without a run id there is nothing to merge on: it refreshes, as before.
   */
  request(runId: string | null | undefined, options?: AgentChatSettledRunRefreshOptions): AgentChatSettledRunRefreshOutcome
  /** The container is going away: nothing scheduled may navigate after it. */
  cancel(): void
}

export function createAgentChatSettledRunRefresh(input: {
  refresh: () => void
  answerOnScreenDelayMs?: number
  memory?: number
  schedule?: (callback: () => void, delayMs: number) => unknown
  unschedule?: (handle: unknown) => void
}): AgentChatSettledRunRefresh {
  const delayMs = input.answerOnScreenDelayMs ?? AGENT_CHAT_SETTLED_RUN_REFRESH_AFTER_LIVE_ANSWER_MS
  const memory = Math.max(1, input.memory ?? AGENT_CHAT_SETTLED_RUN_REFRESH_MEMORY)
  const schedule = input.schedule ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const unschedule = input.unschedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  // Insertion-ordered, so the oldest run ids are the ones forgotten.
  const answeredRunIds = new Set<string>()
  const scheduled = new Set<unknown>()
  return {
    request(runId, options = {}) {
      const key = (runId ?? "").trim()
      if (key) {
        if (answeredRunIds.has(key)) return "already_refreshed"
        answeredRunIds.add(key)
        while (answeredRunIds.size > memory) {
          const oldest = answeredRunIds.values().next().value
          if (oldest === undefined) break
          answeredRunIds.delete(oldest)
        }
      }
      if (options.answerOnScreen) {
        const handle: unknown = schedule(() => {
          scheduled.delete(handle)
          input.refresh()
        }, delayMs)
        scheduled.add(handle)
        return "scheduled"
      }
      input.refresh()
      return "refreshed"
    },
    cancel() {
      for (const handle of scheduled) unschedule(handle)
      scheduled.clear()
    },
  }
}

/**
 * The projection poll's part (it re-reads a run every few seconds while it
 * runs). It asks for the route only for a run it merely WATCHES — re-entered
 * after a reload, stopped from the Running panel, claimed off the queue — for
 * which it is the only witness. A run whose lifecycle is attached in this
 * Studio is settled by that lifecycle, which knows when the answer it showed
 * has been saved.
 */
export function shouldAgentChatPollRefreshSettledRun(input: {
  settled: boolean
  lifecycleOwnsRun: boolean
}): boolean {
  return input.settled && !input.lifecycleOwnsRun
}
