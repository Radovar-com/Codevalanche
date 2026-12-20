/**
 * THE BOOT'S UNFINISHED REQUESTS (speed audit, item 3, 2026-11-08).
 *
 * Resource Timing lists a request only once its body has ENDED. So the
 * `bootRequests` field of `studio.interactive` could never name the read a
 * slow boot was waiting on: on the owner's slow boots of 8 Nov 2026 (16 s, 21 s,
 * 47 s and once 26 minutes) the field held about fifteen finished requests and
 * nothing at all after 1.6 s, and what the window was waiting for stayed a
 * guess.
 *
 * This keeps, for the boot window only, the PATHNAME and start time of every
 * same-origin `fetch` that has not answered yet, so the milestone can print it
 * as `path:start/-/p` next to the finished ones.
 *
 * WHAT IT MAY HOLD. A pathname and a number, never a query, a header or a body:
 * the summary stars every segment that is not a route word before anything
 * reaches `main.log` (`summarizeCodevalancheDesktopBootRequestPath`).
 *
 * WHAT IT MAY NOT DO. Change a request. The wrapper hands the caller's own
 * arguments to the original `fetch`, returns a promise that settles with the
 * same response or the same error, and stays a plain pass-through once
 * stopped. A promise the caller never handles still reports as unhandled,
 * because the wrapper returns the CHAINED promise rather than marking the
 * original handled. "Answered" means headers arrived: a stream that stays open
 * is not reported as stuck.
 *
 * WHEN. Started where the Studio closes the boot's background-read barrier
 * (`StudioLayoutChrome`), stopped right after the `studio.interactive`
 * milestone is written. A boot that never becomes interactive keeps it: at most
 * `MAX_TRACKED` entries, each removed when its request answers.
 */
export type CodevalancheDesktopBootRequestInFlight = {
  readonly pathname: string
  readonly startAtMs: number
}

type FetchLike = (input: unknown, init?: unknown) => unknown

export type CodevalancheDesktopBootRequestTrackerScope = {
  fetch: FetchLike
  readonly location: { readonly origin: string; readonly href: string }
  readonly performance: { now(): number }
}

const MAX_TRACKED = 64

type Tracker = {
  readonly scope: CodevalancheDesktopBootRequestTrackerScope
  readonly original: FetchLike
  readonly wrapper: FetchLike
  readonly inFlight: Map<number, CodevalancheDesktopBootRequestInFlight>
  readonly origin: string
  readonly base: string
  next: number
  active: boolean
}

let current: Tracker | null = null
/** One boot per document: a Studio remount after the boot does not track again. */
let documentBootClosed = false

function requestUrl(input: unknown): string | null {
  if (typeof input === "string") return input
  if (!input || typeof input !== "object") return null
  const candidate = input as { readonly url?: unknown; readonly href?: unknown }
  if (typeof candidate.url === "string") return candidate.url
  if (typeof candidate.href === "string") return candidate.href
  return null
}

function track(state: Tracker, input: unknown): number {
  try {
    if (!state.active || state.inFlight.size >= MAX_TRACKED) return -1
    const raw = requestUrl(input)
    if (raw === null) return -1
    const url = new URL(raw, state.base)
    if (url.origin !== state.origin) return -1
    const startAtMs = state.scope.performance.now()
    if (!Number.isFinite(startAtMs)) return -1
    const id = state.next++
    state.inFlight.set(id, { pathname: url.pathname, startAtMs })
    return id
  } catch {
    return -1
  }
}

/** Idempotent. Returns false when nothing was installed (no fetch, no window). */
export function startCodevalancheDesktopBootRequestTracker(
  scope?: CodevalancheDesktopBootRequestTrackerScope,
): boolean {
  if (current?.active || (!scope && documentBootClosed)) return false
  try {
    const target = scope ?? (typeof window === "undefined"
      ? null
      : globalThis as unknown as CodevalancheDesktopBootRequestTrackerScope)
    if (!target) return false
    const original = target.fetch
    if (typeof original !== "function") return false
    const state: Tracker = {
      scope: target,
      original,
      wrapper: function codevalancheBootRequestFetch(input: unknown, init?: unknown): unknown {
        const id = track(state, input)
        const settle = () => { state.inFlight.delete(id) }
        let answer: unknown
        try {
          answer = Reflect.apply(original, target, [input, init])
        } catch (error) {
          settle()
          throw error
        }
        if (id < 0) return answer
        if (!answer || typeof (answer as PromiseLike<unknown>).then !== "function") {
          settle()
          return answer
        }
        return (answer as Promise<unknown>).then(
          (response) => { settle(); return response },
          (error: unknown) => { settle(); throw error },
        )
      },
      inFlight: new Map(),
      origin: target.location.origin,
      base: target.location.href,
      next: 0,
      active: true,
    }
    target.fetch = state.wrapper
    current = state
    return true
  } catch {
    return false
  }
}

/** The requests still waiting for an answer, oldest first. */
export function readCodevalancheDesktopBootRequestsInFlight(): readonly CodevalancheDesktopBootRequestInFlight[] {
  if (!current) return []
  return [...current.inFlight.values()].sort((left, right) => left.startAtMs - right.startAtMs)
}

/**
 * Stops tracking and gives the original `fetch` back, unless something else
 * wrapped it after us: then the wrapper stays in that chain as a pass-through.
 */
export function stopCodevalancheDesktopBootRequestTracker(): void {
  const state = current
  if (!state) return
  current = null
  if (state.scope === (globalThis as unknown)) documentBootClosed = true
  state.active = false
  state.inFlight.clear()
  try {
    if (state.scope.fetch === state.wrapper) state.scope.fetch = state.original
  } catch { /* A frozen global keeps the inert wrapper; it only passes calls through. */ }
}
