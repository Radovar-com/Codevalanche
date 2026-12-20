const WORK = ["workspaceRootIdentity", "workspaceRootIdentityShared", "workspaceRootRealpathNative", "workspaceRootRealpathFallback", "workspaceRecovery", "workspaceRecoveryRetry", "workspaceDurabilityEvidence", "workspaceDurabilityShared", "workspaceManifestRead", "workspaceRegistryListing", "workspaceRegistryCensus", "temporarySweepSlice", "processIdentityNative", "processIdentityPowerShell",
  "journalPreparation", "journalStoreOpen", "journalIndexReady", "journalHydrationCheckpoint", "journalHydrationWalk"] as const
type Work = typeof WORK[number]
type Counter = { count: number; pending: number; failures: number; totalMs: number; maxMs: number }
type State = { now: () => number; deadline: number; ended: boolean; counters: Partial<Record<Work, Counter>> }
type Globals = typeof globalThis & { __codevalancheStartupWork?: State }
const globals = globalThis as Globals

/** One startup window. Fixed counters only; durations overlap and are not additive wall time. */
export function startCodevalancheStartupWorkObservation(input: { now?: () => number; windowMs?: number } = {}) {
  const now = input.now ?? (() => performance.now())
  const state: State = { now, deadline: now() + (input.windowMs ?? 15_000), ended: false, counters: {} }
  globals.__codevalancheStartupWork = state
  return {
    finish() {
      state.ended = true
      if (globals.__codevalancheStartupWork === state) delete globals.__codevalancheStartupWork
      return structuredClone(state.counters)
    },
  }
}

/**
 * How many of one kind of work this window has counted so far.
 *
 * Added for the Running route. `authorize` is the only phase of that route that
 * AWAITS, so it absorbs whatever else is blocking the loop, and one opaque
 * millisecond number cannot say whether the phase DID the work or merely waited
 * behind somebody else's. A caller that brackets its own phase with two reads of
 * this counter reports the work that phase performed, which is the number the
 * next installed candidate has to move.
 *
 * Zero when no window is open, so a steady-state poll reports zeros rather than
 * making a route depend on diagnostics having been started at all. It is a read
 * of a fixed counter: never a path, an identity or a tenant-attributable value.
 */
export function readCodevalancheStartupWorkCount(name: Work): number {
  try {
    const state = globals.__codevalancheStartupWork
    if (!state || state.ended) return 0
    return state.counters[name]?.count ?? 0
  } catch { return 0 }
}

/**
 * Whether the sidecar is still inside its startup observation window.
 *
 * The window is the boot budget A3/A4 is measured against, and it is the only
 * thing in the process that already knows when boot is over. A background
 * service that iterates TENANTS asks this before doing so, instead of racing a
 * timer of its own against the same fifteen seconds: the beat's initial delay
 * and this window are both 15_000 ms armed from `instrumentation.ts`, in the
 * same tick, so "after the delay" and "after the window" differed by whichever
 * timer Node happened to run first.
 *
 * False when no window was ever opened, so a sidecar started without
 * diagnostics is never held back by a window that does not exist.
 */
export function isCodevalancheStartupWorkObservationOpen(): boolean {
  try {
    const state = globals.__codevalancheStartupWork
    if (!state || state.ended) return false
    return state.now() < state.deadline
  } catch { return false }
}

/**
 * Counts one occurrence of work that was NOT performed because it was shared.
 *
 * A saving has to be as visible as the cost, or the next candidate can only
 * report that a number went down and not that the sharing is what took it down.
 */
export function countCodevalancheStartupWork(name: Work): void {
  measureCodevalancheStartupWork(name, () => undefined)
}

function begin(name: Work): ((failed: boolean) => void) | null {
  try {
    const state = globals.__codevalancheStartupWork
    if (!state || state.ended || !WORK.includes(name)) return null
    const started = state.now()
    if (started >= state.deadline) return null
    const counter = state.counters[name] ??= { count: 0, pending: 0, failures: 0, totalMs: 0, maxMs: 0 }
    counter.count++
    counter.pending++
    return failed => {
      try {
        if (state.ended) return
        const elapsed = Math.max(0, state.now() - started)
        counter.pending--
        counter.failures += Number(failed)
        counter.totalMs = Math.round((counter.totalMs + elapsed) * 1000) / 1000
        counter.maxMs = Math.round(Math.max(counter.maxMs, elapsed) * 1000) / 1000
      } catch { /* Timing cannot change work outcomes. */ }
    }
  } catch { return null }
}

export function measureCodevalancheStartupWork<T>(name: Work, work: () => T): T {
  const finish = begin(name)
  let failed = true
  try { const result = work(); failed = false; return result } finally { finish?.(failed) }
}

export async function measureCodevalancheStartupWorkAsync<T>(name: Work, work: () => Promise<T>): Promise<T> {
  const finish = begin(name)
  let failed = true
  try { const result = await work(); failed = false; return result } finally { finish?.(failed) }
}
