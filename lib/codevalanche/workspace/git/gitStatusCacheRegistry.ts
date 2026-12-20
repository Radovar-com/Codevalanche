import { CodevalancheGitStatusCache } from "./gitStatusCache.ts"

/**
 * The process-wide status cache, and the ONE function every Codevalanche write door
 * calls after it changes a repository.
 *
 * Why a registry at all: `CodevalancheGitStatusCache` is injectable per read, which
 * is right for testing and wrong for invalidation — a write door cannot know
 * which caller's cache instance is holding a model of the repository it just
 * changed. Without a shared instance, "invalidate at every write door" is not
 * implementable, only claimable.
 *
 * Why the explicit call is the authority, restated because it is easy to lose:
 * the cache key is (repository, HEAD oid, index mtime, index size). Filesystem
 * timestamp granularity means a same-tick, same-size index rewrite carries the
 * same key, so the key alone can serve a model that already lost. The key is a
 * backstop for edits Codevalanche did not make — an external `git add` in the user's
 * own terminal. For Codevalanche's OWN writes the call below is the proof, and the
 * `staleAfterMs` bound is what keeps the backstop's failure window finite.
 *
 * `additionalCaches` exists because a surface that legitimately holds its own
 * cache (a long-lived Studio session, say) must not be invisible to the write
 * doors. Registering is how a private cache buys into the same invalidation.
 */

export const codevalancheGitStatusCache = new CodevalancheGitStatusCache()

const additionalCaches = new Set<CodevalancheGitStatusCache>()

/**
 * Call this AFTER a write that could have changed the index, HEAD or the
 * working tree of `repositoryPath`. Returns how many caches actually dropped an
 * entry, which is diagnostic only: zero is the common and correct answer when
 * nothing had been read yet, so a caller must never treat it as failure.
 */
export function invalidateCodevalancheGitStatusCache(repositoryPath: string): number {
  let dropped = codevalancheGitStatusCache.invalidate(repositoryPath) ? 1 : 0
  for (const cache of additionalCaches) {
    if (cache.invalidate(repositoryPath)) dropped += 1
  }
  return dropped
}

