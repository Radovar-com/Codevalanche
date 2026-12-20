/**
 * `router.refresh()`, collapsed when several runs finish at once.
 *
 * The run lifecycle refreshes the route whenever a run completes, because the
 * server may hold assistant text the stream never delivered (see the
 * `no-chat-entry` branch in `agentChatDesktopProtocolRunLifecycle.ts`). That is
 * right for one run. But `AgentChatContainer` is mounted once per workspace and
 * every run in that workspace completes through it, so ten queued tasks landing
 * together fired ten full RSC refetches of the same route -- each one a fetch,
 * a server render and a client-side reconciliation of the whole Studio.
 *
 * A refresh has no arguments and no per-caller result: N refreshes in a row
 * fetch the same route N times and the last answer is the one that survives.
 * Collapsing them is therefore not a behaviour change, it is removing repeats.
 *
 * Leading edge fires immediately, so a single completion is exactly as fast as
 * before. Anything asked for during the window that follows is served by ONE
 * trailing refresh at the end of it, which is strictly newer than the requests
 * that asked for it.
 */
export const CODEVALANCHE_ROUTER_REFRESH_COALESCE_MS = 400

export function createCoalescedRouterRefresh(
  refresh: () => void,
  options?: {
    windowMs?: number
    setTimeoutImpl?: (handler: () => void, timeoutMs: number) => unknown
    clearTimeoutImpl?: (handle: unknown) => void
  },
): { refresh: () => void; cancel: () => void } {
  const windowMs = options?.windowMs ?? CODEVALANCHE_ROUTER_REFRESH_COALESCE_MS
  const schedule = options?.setTimeoutImpl ?? ((handler, timeoutMs) => setTimeout(handler, timeoutMs))
  const unschedule = options?.clearTimeoutImpl ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let cooldown: unknown = null
  let trailingRequested = false

  const openWindow = () => {
    cooldown = schedule(() => {
      cooldown = null
      if (!trailingRequested) return
      trailingRequested = false
      refresh()
      // A trailing refresh is itself a refresh, so it opens the next window;
      // a steady stream of completions therefore costs one refresh per window
      // rather than one per completion, and stops on its own when they stop.
      openWindow()
    }, windowMs)
  }

  return {
    refresh: () => {
      if (cooldown !== null) {
        trailingRequested = true
        return
      }
      refresh()
      openWindow()
    },
    cancel: () => {
      if (cooldown !== null) unschedule(cooldown)
      cooldown = null
      trailingRequested = false
    },
  }
}
