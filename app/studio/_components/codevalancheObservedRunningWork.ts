import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { scheduleCancellableBrowserTimeout, type BrowserVisibilitySource } from "@/lib/ui/browserTimer"
import {
  readCurrentRunningWorkSnapshot,
  subscribeCodevalancheRunningWork,
  type CodevalancheRunningWorkSnapshotState,
} from "./useCodevalancheRunningWork"

const OBSERVED_RUN_READ_INTERVAL_MS = 5_000

/** Re-read a projection when its running-work cursor advances. */
export function watchObservedRunningWork(
  runId: string,
  read: () => Promise<void>,
  options: {
    readOnMount?: boolean
    hasWorkingChild?: () => boolean
    visibility?: BrowserVisibilitySource | null
  } = {},
): () => void {
  const scope = notificationSessionScope()
  if (!scope) return () => {}
  const version = (snapshot: CodevalancheRunningWorkSnapshotState) => {
    if (snapshot.sessionScope !== scope || !snapshot.cursor || !snapshot.loaded || snapshot.error) return null
    const row = snapshot.items.find(item => item.runId === runId)
    return { ...snapshot.cursor, runSeq: row?.lastSeq ?? null }
  }
  const hidden = () => options.visibility?.visibilityState === "hidden"
  let observed = version(readCurrentRunningWorkSnapshot())
  let pending = options.readOnMount === true || (!hidden() && observed?.runSeq != null)
  let inFlight = false
  let disposed = false
  let nextReadAt = 0
  let cancelDelay: (() => void) | null = null
  const flush = () => {
    if (disposed || inFlight || cancelDelay || !pending || hidden() || notificationSessionScope() !== scope) return
    const delay = nextReadAt - performance.now()
    if (delay > 0) {
      cancelDelay = scheduleCancellableBrowserTimeout(() => {
        cancelDelay = null
        flush()
      }, delay)
      return
    }
    inFlight = true
    pending = false
    nextReadAt = performance.now() + OBSERVED_RUN_READ_INTERVAL_MS
    const finish = () => {
      inFlight = false
      flush()
    }
    void read().then(finish, finish)
  }
  const onVisibilityChange = () => {
    if (hidden()) {
      cancelDelay?.()
      cancelDelay = null
      return
    }
    nextReadAt = 0
    flush()
  }
  options.visibility?.addEventListener("visibilitychange", onVisibilityChange)
  flush()
  const stop = subscribeCodevalancheRunningWork(snapshot => {
    const next = version(snapshot)
    if (!next) return
    const hadOrHasRun = observed?.runSeq != null || next.runSeq !== null
    const changed = ((options.readOnMount || hadOrHasRun)
      && (!observed || next.epoch !== observed.epoch || next.runSeq !== observed.runSeq))
      // A native background child can outlive the parent row.
      || (next.runSeq === null && next.seq !== observed?.seq && options.hasWorkingChild?.())
    observed = next
    if (!changed) return
    pending = true
    flush()
  })
  return () => {
    disposed = true
    cancelDelay?.()
    options.visibility?.removeEventListener("visibilitychange", onVisibilityChange)
    stop()
  }
}
