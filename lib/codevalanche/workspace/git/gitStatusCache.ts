import path from "node:path"

import type { CodevalancheGitStatusReadModel } from "./gitStatusPorcelainV2.ts"

/**
 * Cache for parsed `git status` read models.
 *
 * The key is (repository path, HEAD oid, index mtime, index size). That triple
 * is a HINT, not a proof: filesystem timestamp granularity means two different
 * index writes inside the same tick can carry the same mtime, and on a
 * same-size rewrite the size does not move either. This is the "racily clean"
 * problem Git itself carries in its own index format, and no key built from
 * stat data can close it.
 *
 * So freshness has two other guards, and both are deliberate:
 *   - `staleAfterMs` bounds how long a repeated-mtime write can hide behind a
 *     cached entry. It is a required decision, not an optional optimisation.
 *   - `invalidate*` is the authority. Anything in Codevalanche that writes to a
 *     workspace must call it; the key exists to catch external edits, not to
 *     excuse skipping the explicit call.
 */

export type CodevalancheGitStatusCacheKey = {
  readonly repositoryPath: string
  /** `null` on an unborn HEAD, which is a real and cacheable state. */
  readonly headOid: string | null
  readonly indexMtimeMs: number
  readonly indexSizeBytes: number
}

export type CodevalancheGitStatusCacheStats = {
  readonly hits: number
  readonly misses: number
  readonly staleEvictions: number
  readonly capacityEvictions: number
  readonly invalidations: number
}

export type CodevalancheGitStatusCacheOptions = {
  /** Hard bound on how long a cached model may be served. Default 1000ms. */
  readonly staleAfterMs?: number
  /** Default 32 repositories' worth of entries. */
  readonly maxEntries?: number
  /** Injectable clock so the age bound is testable without sleeping. */
  readonly now?: () => number
}

type CacheRecord = {
  readonly key: CodevalancheGitStatusCacheKey
  readonly model: CodevalancheGitStatusReadModel
  readonly storedAtMs: number
}

const DEFAULT_STALE_AFTER_MS = 1_000
const DEFAULT_MAX_ENTRIES = 32

export class CodevalancheGitStatusCache {
  readonly #entries = new Map<string, CacheRecord>()
  readonly #staleAfterMs: number
  readonly #maxEntries: number
  readonly #now: () => number
  #hits = 0
  #misses = 0
  #staleEvictions = 0
  #capacityEvictions = 0
  #invalidations = 0

  constructor(options: CodevalancheGitStatusCacheOptions = {}) {
    const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
      throw new RangeError("codevalanche_git_status_cache_stale_after_ms_invalid")
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError("codevalanche_git_status_cache_max_entries_invalid")
    }
    this.#staleAfterMs = staleAfterMs
    this.#maxEntries = maxEntries
    this.#now = options.now ?? Date.now
  }

  get size(): number {
    return this.#entries.size
  }

  stats(): CodevalancheGitStatusCacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      staleEvictions: this.#staleEvictions,
      capacityEvictions: this.#capacityEvictions,
      invalidations: this.#invalidations,
    }
  }

  get(key: CodevalancheGitStatusCacheKey): CodevalancheGitStatusReadModel | null {
    const slot = codevalancheGitStatusCacheSlot(key.repositoryPath)
    const record = this.#entries.get(slot)
    if (!record) {
      this.#misses += 1
      return null
    }
    if (this.#now() - record.storedAtMs >= this.#staleAfterMs) {
      this.#entries.delete(slot)
      this.#staleEvictions += 1
      this.#misses += 1
      return null
    }
    if (!codevalancheGitStatusCacheKeysEqual(record.key, key)) {
      // A different HEAD or a moved index is a different repository state. Drop
      // the record rather than keep it around to be re-checked; keeping it can
      // only ever serve a model that already lost.
      this.#entries.delete(slot)
      this.#misses += 1
      return null
    }
    this.#hits += 1
    return record.model
  }

  set(key: CodevalancheGitStatusCacheKey, model: CodevalancheGitStatusReadModel): void {
    const slot = codevalancheGitStatusCacheSlot(key.repositoryPath)
    // Re-inserting must move the entry to the end of the Map's insertion order,
    // otherwise the eviction below drops the hottest repository first.
    this.#entries.delete(slot)
    this.#entries.set(slot, { key, model, storedAtMs: this.#now() })
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next()
      if (oldest.done) break
      this.#entries.delete(oldest.value)
      this.#capacityEvictions += 1
    }
  }

  /** Returns true when something was actually dropped. */
  invalidate(repositoryPath: string): boolean {
    const dropped = this.#entries.delete(codevalancheGitStatusCacheSlot(repositoryPath))
    if (dropped) this.#invalidations += 1
    return dropped
  }

  invalidateAll(): number {
    const dropped = this.#entries.size
    this.#entries.clear()
    this.#invalidations += dropped
    return dropped
  }
}

/**
 * Windows path comparison is case-insensitive, so `C:\Repo` and `c:\repo` are
 * one repository and must share one slot. Anywhere else they are two.
 */
export function codevalancheGitStatusCacheSlot(repositoryPath: string): string {
  const resolved = path.resolve(repositoryPath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export function codevalancheGitStatusCacheKeysEqual(
  left: CodevalancheGitStatusCacheKey,
  right: CodevalancheGitStatusCacheKey,
): boolean {
  return codevalancheGitStatusCacheSlot(left.repositoryPath) === codevalancheGitStatusCacheSlot(right.repositoryPath)
    && left.headOid === right.headOid
    && left.indexMtimeMs === right.indexMtimeMs
    && left.indexSizeBytes === right.indexSizeBytes
}
