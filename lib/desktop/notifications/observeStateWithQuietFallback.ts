import { STUDIO_REQUEST_TIMEOUT_MS, studioRequestSignal } from "../../client-runtime/studioRequest.ts"
import type { BrowserVisibilitySource } from "../../ui/browserTimer.ts"
import { getStateNotificationClient, STATE_SOURCES, type StateSource } from "./stateNotificationClient.ts"

type FallbackRead = { dueAt: number; run: () => void; cancelled: boolean }
const fallbackReads = new Set<FallbackRead>()
let nextFallbackAt = Infinity
let fallbackTimer: ReturnType<typeof setTimeout> | undefined

function armFallback() {
  let first = Infinity
  for (const pending of fallbackReads) first = Math.min(first, pending.dueAt)
  if (first === nextFallbackAt) return
  if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
  nextFallbackAt = first
  fallbackTimer = Number.isFinite(first)
    ? setTimeout(runFallbacks, Math.max(0, Math.ceil(first - performance.now())))
    : undefined
}

function runFallbacks() {
  fallbackTimer = undefined
  nextFallbackAt = Infinity
  const now = performance.now()
  const due: FallbackRead[] = []
  for (const pending of fallbackReads) {
    if (pending.dueAt <= now) {
      fallbackReads.delete(pending)
      due.push(pending)
    }
  }
  armFallback()
  for (const pending of due) {
    if (!pending.cancelled) pending.run()
  }
}

/** One timer per renderer for all quiet state reads, with each observer's own deadline. */
export function scheduleQuietStateRead(run: () => void, delayMs: number): () => void {
  const pending = { dueAt: performance.now() + delayMs, run, cancelled: false }
  fallbackReads.add(pending)
  armFallback()
  return () => {
    pending.cancelled = true
    if (fallbackReads.delete(pending)) armFallback()
  }
}

/** Some consumers also run with a renderer whose client predates their source. */
export function subscribeToKnownStateSource(
  name: string,
  change: (sources?: ReadonlySet<StateSource>) => void,
  client?: Pick<ReturnType<typeof getStateNotificationClient>, "subscribe">,
  availability?: (ready: boolean) => void,
) {
  const source = STATE_SOURCES.find(candidate => candidate === name)
  return source === undefined ? () => {} : (client ?? getStateNotificationClient()).subscribe(source, change, availability)
}

/** A ready stream can be silent for one source, including on older engines. */
export function observeStateWithQuietFallback(
  source: string,
  read: (signal: AbortSignal, cause: "change" | "quiet") => Promise<void>,
  delayMs: number,
  needsFallback = () => true,
  options: {
    visibility?: BrowserVisibilitySource | null
    delayWhenReadyMs?: number
    /** Requires a dedicated change on the current connection and a successful read. */
    delayWhenSourceObservedMs?: number
  } = {},
) {
  const lifetime = new AbortController()
  const visible = () => options.visibility?.visibilityState !== "hidden"
  let cancelTimer: (() => void) | undefined
  let reading = false
  let queued = false
  let ready = false
  let sourceObserved = false

  function clearTimer() {
    cancelTimer?.()
    cancelTimer = undefined
  }

  function arm() {
    if (reading || cancelTimer || lifetime.signal.aborted || !visible() || !needsFallback()) return
    const observedDelayMs = sourceObserved ? options.delayWhenSourceObservedMs : undefined
    const nextDelayMs = ready ? observedDelayMs ?? options.delayWhenReadyMs ?? delayMs : delayMs
    cancelTimer = scheduleQuietStateRead(() => refresh("quiet"), nextDelayMs)
  }

  function refresh(cause: "change" | "quiet" = "change") {
    if (lifetime.signal.aborted || !visible()) return
    clearTimer()
    if (reading) {
      queued = true
      return
    }
    reading = true
    const signal = studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, lifetime.signal) ?? lifetime.signal
    void read(signal, cause).catch(() => {
      sourceObserved = false
    }).finally(() => {
      reading = false
      if (queued) {
        queued = false
        refresh()
      } else {
        arm()
      }
    })
  }

  const unsubscribe = subscribeToKnownStateSource(source, sources => {
    if (ready && sources?.size === 1 && sources.values().next().value === source) sourceObserved = true
    refresh()
  }, undefined, available => {
    sourceObserved = false
    ready = available
    clearTimer()
    arm()
  })
  const onVisibility = () => { if (visible()) refresh(); else clearTimer() }
  options.visibility?.addEventListener("visibilitychange", onVisibility)
  arm()
  return {
    refresh,
    release() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      unsubscribe()
      options.visibility?.removeEventListener("visibilitychange", onVisibility)
      clearTimer()
    },
  }
}
