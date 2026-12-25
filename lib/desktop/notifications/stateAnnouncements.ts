import { getStateNotificationClient, type StateSource } from "./stateNotificationClient.ts"

/**
 * Waiting for one source of the shared notification stream, for a caller that would otherwise
 * hold a connection of its own open (23 Dec 2026).
 *
 * The caller reads, waits for `next`, and reads again. A change announced while it was reading is
 * remembered, so none falls between a read and the wait after it.
 */
export type StateAnnouncements = {
  /** The stream is delivering now. When it is not, the caller asks in its own way. */
  healthy(): boolean
  /** Resolves at the next change, or when the stream comes or goes, `quietMs` pass, or `signal` aborts. */
  next(quietMs: number, signal: AbortSignal): Promise<void>
  /** The next wait does not wait: the last read left something behind. */
  again(): void
  close(): void
}

type StateStream = Pick<ReturnType<typeof getStateNotificationClient>, "subscribe">

/** `onHealthy`: the stream is delivering (again), so a held ask can let its connection go. */
export function openStateAnnouncements(source: StateSource, onHealthy: () => void = () => {}, stream: StateStream = getStateNotificationClient()): StateAnnouncements {
  let healthy = false
  let pending = true
  let wake: (() => void) | null = null
  const announce = () => { pending = true; wake?.() }
  const release = stream.subscribe(source, announce, ready => {
    healthy = ready
    announce()
    if (ready) onHealthy()
  })
  return {
    healthy: () => healthy,
    async next(quietMs, signal) {
      if (!pending && !signal.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await new Promise<void>(resolve => {
          wake = () => {
            clearTimeout(timer)
            signal.removeEventListener("abort", wake!)
            wake = null
            resolve()
          }
          signal.addEventListener("abort", wake, { once: true })
          timer = setTimeout(wake, quietMs)
        })
      }
      // Several announcements in one turn are one read.
      await Promise.resolve()
      pending = false
    },
    again: () => { pending = true },
    close: release,
  }
}
