export type StudioSidebarOrganizerHydrationDecision = {
  /** The durable document to seed the cache from, or null to leave it alone. */
  seed: string | null
  /** Whether the in-memory state may be written to `localStorage`. */
  mirrorAllowed: boolean
  /** Whether it may be published over the durable document. */
  publishAllowed: boolean
}

/**
 * What one mount may do with the organizer state — decided here, as data,
 * because getting it wrong costs the user every group they ever made.
 *
 * - SEED only into an empty cache. After a restart the loopback origin is new,
 *   so the cache is empty while the document on disk holds the truth. A later
 *   mount in the same boot finds a cache and must not be handed the read's
 *   older copy over this boot's edits.
 * - MIRROR only a state that is the user's OWN: the cache already held it, or
 *   the read said what disk holds. With neither, the state is a
 *   freshly-initialised default, and writing that to the cache would hand the
 *   next mount an entry it cannot tell from the real thing — which is exactly
 *   how one failed read used to end up published over the durable document.
 * - PUBLISH only after a read that SUCCEEDED. A failed read says nothing about
 *   what is on disk, and a cache entry says what this boot is working from,
 *   never whether the durable copy may be overwritten.
 */
export function decideStudioSidebarOrganizerHydration(input: {
  cachedEntry: string | null
  serialized: string | null
  durableWritesAllowed: boolean
}): StudioSidebarOrganizerHydrationDecision {
  const cacheHoldsUserState = input.cachedEntry !== null
  return {
    seed: cacheHoldsUserState ? null : input.serialized,
    mirrorAllowed: cacheHoldsUserState || input.durableWritesAllowed,
    publishAllowed: input.durableWritesAllowed,
  }
}
