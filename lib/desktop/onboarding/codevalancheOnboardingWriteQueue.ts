/**
 * One writer at a time for the onboarding record.
 *
 * THE BUG THIS EXISTS TO PREVENT, found by the end-to-end journey. Every
 * onboarding write is a read-modify-write against the WHOLE settings document,
 * because that is the shape of the canonical settings API. Two of them in
 * flight at once is a lost update:
 *
 *   navigation write:  GET (no permission level) ─────────────► PUT (no level)
 *   permission write:       GET ──► PUT (level = plan)
 *
 * The navigation write's PUT is built on a snapshot taken before the permission
 * write landed, so it reverts it — and reverts it silently, because both
 * requests answered `ok: true`. In the journey this showed up as a permission
 * level that the UI displayed (from optimistic local state) and the server did
 * not have; the same race sent "Resume later" back to the welcome slide.
 *
 * The fix is not a lock and not a retry: it is serialisation. A user clicking
 * through a setup flow generates at most a handful of writes a second, so a
 * queue costs nothing and removes the interleaving entirely.
 *
 * WHY A FAILURE DOES NOT WEDGE IT. Each entry's rejection is delivered to its
 * own caller, and the chain continues from a settled promise regardless — a
 * read-only settings file must make one write fail, not every write after it.
 */

export type CodevalancheOnboardingWriteQueue = {
  run<T>(task: () => T | Promise<T>): Promise<T>
}

export function createCodevalancheOnboardingWriteQueue(): CodevalancheOnboardingWriteQueue {
  // The tail is deliberately a promise nobody awaits for its VALUE - only for
  // its settling. `.then(undefined, () => {})` is what keeps a rejection from
  // propagating down the chain into unrelated writes.
  let tail: Promise<unknown> = Promise.resolve()

  return {
    run<T>(task: () => T | Promise<T>): Promise<T> {
      const result = tail.then(() => task())
      tail = result.then(undefined, () => {})
      return result
    },
  }
}

/**
 * The queue every onboarding surface shares.
 *
 * Module-level on purpose: the walk, the Setup Guide and the compact checklist
 * can all be mounted at once, and they all write the same file. A per-component
 * queue would serialise each of them against itself and none of them against
 * the others, which is the interesting case.
 */
export const CODEVALANCHE_ONBOARDING_WRITE_QUEUE = createCodevalancheOnboardingWriteQueue()
