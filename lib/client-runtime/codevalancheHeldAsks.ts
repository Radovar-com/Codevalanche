/**
 * Held asks give way to an urgent request (COR-STOP3, 6 Dec 2026).
 *
 * The page reaches the app over plain HTTP/1.1 on one address, and the
 * browser opens at most six connections to one address. While a run is live,
 * six of them are already busy for good: the app's notifications, the running
 * work, the projects' attention, the open run's events, and two held asks (the
 * embedded browser's 25 s ask for commands, and the browser-consent ask). A
 * Stop pressed then waited in the browser's own queue, never reached the app,
 * ran out of time twice (8 s + 8 s) and the agent kept working.
 *
 * A held ask is the only one of those that can be let go without losing
 * anything: the server just answers the next ask. So an urgent request first
 * lets every held ask go (which frees its connection at once), and no held
 * ask is asked again until the urgent request has its answer.
 */
export type CodevalancheHeldAsks = {
  /**
   * A held ask is about to be sent: null when nothing urgent is under way (send it now, in the
   * same turn), else a promise that resolves once the urgent request has settled.
   */
  whenClear(signal?: AbortSignal): Promise<void> | null
  /** Register a held ask in flight; `letGo` aborts it. Returns the unregister. */
  hold(letGo: () => void): () => void
  /** Give an urgent caller the connections now. Release in finally, after any retries. */
  beginUrgent(signal?: AbortSignal): () => void
  /** Lets every held ask go, then runs `work`; held asks wait for completion or cancellation. */
  urgent<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>
}

export function createCodevalancheHeldAsks(): CodevalancheHeldAsks {
  const held = new Set<() => void>()
  const waiting = new Set<() => void>()
  const urgent = new Set<() => void>()
  function beginUrgent(signal?: AbortSignal) {
    signal?.throwIfAborted()
    const release = () => {
      signal?.removeEventListener("abort", release)
      if (urgent.delete(release) && urgent.size === 0) for (const done of [...waiting]) done()
    }
    urgent.add(release)
    try {
      signal?.addEventListener("abort", release, { once: true })
      for (const letGo of [...held]) letGo()
      return release
    } catch (error) {
      // A failed handover must not strand waiters or release a different Stop.
      release()
      throw error
    }
  }
  return {
    whenClear(signal) {
      if (urgent.size === 0 || signal?.aborted) return null
      return new Promise<void>((resolve) => {
        const done = () => {
          waiting.delete(done)
          signal?.removeEventListener("abort", done)
          resolve()
        }
        waiting.add(done)
        signal?.addEventListener("abort", done, { once: true })
      })
    },
    hold(letGo) {
      const entry = () => letGo()
      held.add(entry)
      if (urgent.size > 0) {
        try { entry() } catch (error) {
          held.delete(entry)
          throw error
        }
      }
      return () => { held.delete(entry) }
    },
    beginUrgent,
    async urgent(work, signal) {
      const release = beginUrgent(signal)
      try {
        signal?.throwIfAborted()
        return await work()
      } finally {
        release()
      }
    },
  }
}

/** The page's one set: every held ask and every Stop share the same six connections. */
export const codevalancheHeldAsks = createCodevalancheHeldAsks()
