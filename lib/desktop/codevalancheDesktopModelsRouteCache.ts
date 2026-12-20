/**
 * The desktop models response cache: stale-while-revalidate, with a snapshot
 * that survives the process.
 *
 * THE COST THIS REMOVES. Every GET /api/codevalanche-desktop/models runs the full
 * provider sweep: the Codex picker discovery spawns the pinned CLI app-server
 * and lists its models over the network, the local-endpoint probes wait on
 * their timeouts, the account gathers stat and spawn. Measured on the published
 * 0.2.0-dev.20260903-161811 binary (2026-09-03, isolated profile): the first
 * request after boot took 43-65 s, a forced-fresh recompute 17-90 s. The Studio
 * composer awaited that inline, so every launch sat at "Loading…" with a red
 * "Permissions unavailable" chip beside it. The owner's rule (2026-09-03): the
 * composer never waits for discovery; everything it needs is cached and only
 * corrected in the background.
 *
 * HOW IT ANSWERS NOW.
 * 1. A memory entry younger than the TTL for the same key is returned as is.
 * 2. Any older memory entry — expired, or computed under a different key
 *    (settings changed, Codex signed in) — is returned IMMEDIATELY, marked
 *    `revalidating: true`, and one background recompute starts (deduplicated
 *    with any request already in flight). The client polls the route again
 *    while `revalidating` stays true, so the corrected answer lands seconds
 *    later without ever having blocked a paint.
 * 3. With no memory entry, the on-disk snapshot (written after every successful
 *    compute, `models-route-snapshot.json` in the profile) seeds the memory
 *    entry and is served the same way — so from the SECOND launch of a profile
 *    onward the picker is instant, and only the very first launch after
 *    install pays for one inline discovery.
 * 4. `fresh` (Settings mutations, an explicit user refresh) always computes
 *    inline: the caller asked for the truth and must not read a stale answer;
 *    a fresh caller still joins a computation already in flight.
 *
 * WHAT IS NEVER SERVED STALE. An answer whose key merely PREDATES this
 * process - the on-disk snapshot from the previous run, an entry whose TTL
 * lapsed - is still served instantly and corrected behind: that is the launch
 * contract above. But an answer this process knows was SUPERSEDED by a change
 * it just performed (a settings write that touched the model authority, an
 * applied credential reload) is not stale, it is wrong, and replaying it made
 * a picker mount right after a key save read `servedFrom:"stale-memory"` with
 * the provider still disabled (lane S, 2026-09-11). Such answers are retired
 * by `retireCodevalancheDesktopModelsRouteStaleAnswers`, and the next read
 * computes instead - the same work the renderer’s own `fresh=1` was already
 * paying for on that path, and never on a launch, where nothing was retired.
 *
 * AN ANSWER THAT SAYS IT IS INCOMPLETE (P5). Since the models route publishes
 * the providers that are already fresh rather than waiting for the slowest one,
 * a successful computation can describe a world that is still being read: one
 * provider `loading`, its models not in the list. Such an answer is served —
 * that is the whole point — but it is not a resting place:
 *
 * - it is marked `revalidating: true` whatever it was served from, so the
 *   renderer's bounded poll asks again,
 * - it never satisfies a later read from memory inside the TTL; it falls to the
 *   stale path, which serves it instantly AND starts the recompute that will
 *   carry the provider's answer,
 * - it is never written to the on-disk snapshot, which stays what it has always
 *   been: the last COMPLETE answer, the one a future launch paints from.
 *
 * The predicate is the caller's (`incomplete`), because what makes an answer
 * incomplete is a fact about the models payload and this module is about
 * freshness. With no predicate, every successful answer is complete and this
 * paragraph describes nothing — which is exactly the behaviour every existing
 * caller keeps.
 *
 * WHEN THE BACKGROUND RECOMPUTE STARTS (`deferBackgroundCompute`). The stale
 * paths above serve instantly and correct behind — but "behind" used to mean
 * "in the same millisecond", and on the owner's installed 0.2.7735 that put the
 * whole sweep inside the boot: `models route answered` in ~110 ms from the
 * snapshot (correct, and unchanged here) and `models discovery computed` at
 * 5 792 ms, spawning the pinned Codex CLI app-server and waiting out every
 * local-endpoint probe timeout while the boot reached interactive at 9.35 s.
 *
 * So the recompute may be GATED. The gate is the caller's — this module does
 * not know what a boot is — and it changes nothing about the answer: the same
 * `servedFrom`, the same `revalidating: true`, the same `catalogGeneration`. It
 * changes only when the work behind it begins. `fresh` never consults it (the
 * caller asked for the truth) and neither does the very first request of a
 * profile (there is nothing to serve while it waits). At most one sweep is
 * parked per (key, retirement generation), so the renderer's poll — which keeps
 * reading `revalidating: true` for as long as the gate is shut — cannot stack
 * N deferred discoveries.
 *
 * THE GATE MAY NOT HOLD A READER THE ANSWER CANNOT SERVE (#34). When the boot
 * the gate waits for needs something the served answer lacks — the composer's
 * selected model, missing from a snapshot — waiting is a cycle that only the
 * gate's ceiling breaks. `bypassDeferral` names that reader; its sweep starts
 * at once.
 *
 * A failed computation is never cached: an inline failure propagates, a
 * background failure keeps the stale answer in place and is reported through
 * `onBackgroundError`, so the next request tries again instead of replaying a
 * crash. The snapshot is written best-effort and never blocks a response.
 */

import { buildCodevalancheProviderConnectionStale } from "../ai/codevalancheProviderConnectionStatus.ts"
import { createHash } from "node:crypto"

export const CODEVALANCHE_DESKTOP_MODELS_ROUTE_CACHE_TTL_MS = 30_000

type CodevalancheDesktopModelsRouteSnapshot = {
  readonly key: string
  readonly payload: unknown
  readonly storedAtMs: number
}

export type CodevalancheDesktopModelsRouteSnapshotStore = {
  readonly read: () => Promise<CodevalancheDesktopModelsRouteSnapshot | null>
  readonly write: (entry: CodevalancheDesktopModelsRouteSnapshot) => Promise<void>
}

/** How a response was served; published on the payload as `servedFrom`. */
type CodevalancheDesktopModelsRouteServedFrom = "compute" | "memory" | "stale-memory" | "stale-snapshot"

/**
 * Retirement generation. Bumped whenever something this process did makes
 * every existing answer describe a world that no longer exists; an entry
 * remembers the generation it was computed under, and only an entry from the
 * CURRENT generation may be served stale. A snapshot seeded from disk carries
 * generation 0, which is also the generation of a process that has retired
 * nothing - so a launch still paints from it without waiting.
 */
let authorityGeneration = 0
const supersededPayloads = new WeakSet<object>()
let latestObservationTicket = 0
let latestObservationKey: string | null = null
let observationEpoch = 0
let observationEpochFloorTicket = 0
let snapshotWriteActive = false
let pendingSnapshotWrite: {
  readonly store: CodevalancheDesktopModelsRouteSnapshotStore
  readonly entry: CodevalancheDesktopModelsRouteSnapshot
  readonly generation: number
  readonly epoch: number
  readonly onError?: (error: unknown) => void
} | null = null

function queueSnapshotWrite(job: NonNullable<typeof pendingSnapshotWrite>): void {
  // One active atomic write and one latest queued answer. A slow disk cannot
  // accumulate an unbounded queue of obsolete catalog snapshots.
  pendingSnapshotWrite = job
  if (snapshotWriteActive) return
  snapshotWriteActive = true
  void (async () => {
    for (;;) {
      const next = pendingSnapshotWrite
      if (!next) {
        snapshotWriteActive = false
        return
      }
      pendingSnapshotWrite = null
      if (next.generation !== authorityGeneration || next.epoch !== observationEpoch) continue
      try {
        await next.store.write(next.entry)
      } catch (error) {
        try { next.onError?.(error) } catch { /* diagnostics cannot strand the queue */ }
      }
    }
  })()
}

/** Status and models share this authority claim before either awaits inventory. */
export function beginCodevalancheDesktopModelsRouteObservation(key: string, ticket: number): boolean {
  if (!Number.isSafeInteger(ticket) || ticket <= 0) return false
  if (ticket < observationEpochFloorTicket) return false
  if (ticket < latestObservationTicket) return key === latestObservationKey
  if (ticket === latestObservationTicket && latestObservationKey !== null && key !== latestObservationKey) return false
  if (ticket > latestObservationTicket) {
    const previousTicket = latestObservationTicket
    latestObservationTicket = ticket
    if (latestObservationKey !== key) {
      latestObservationKey = key
      observationEpoch += 1
      observationEpochFloorTicket = previousTicket + 1
    }
  }
  return true
}
let cacheEntryGeneration = 0
let cacheEntry: CodevalancheDesktopModelsRouteSnapshot | null = null
/**
 * Whether the entry in memory declared itself incomplete (P5). Held beside the
 * entry rather than recomputed, so the predicate runs once per computation and
 * a payload the caller can no longer classify cannot silently change verdict.
 */
let cacheEntryIncomplete = false
/**
 * THE PUBLISHED GENERATION (P5). The renderer polls while an answer is
 * incomplete and must be able to tell "the same world, still being read" from
 * "a different world" — a saved key, a Codex sign-in, a retirement this process
 * performed — because the second one resets what the poll is chasing and how
 * many attempts it is worth.
 *
 * The route's cache key cannot be published: it carries the secret authority's
 * epoch and path. An ORDINAL can. Each distinct key seen in this process gets
 * the next number, and the retirement generation is appended, so the published
 * token changes exactly when the answer's world changes and reveals nothing
 * about what changed. Monotone by construction: the counter never goes back, so
 * even if the map is cleared under the cap below, a key that returns gets a NEW
 * ordinal — which a reader reads as "a different world", the safe direction.
 */
const publishedKeyOrdinals = new Map<string, number>()
const PUBLISHED_KEY_ORDINAL_CAP = 256
let nextPublishedKeyOrdinal = 0
/**
 * The computation in flight, with the RETIREMENT GENERATION it was started
 * under (review finding, 2026-09-12). The key alone was not enough: a
 * `retireCodevalancheDesktopModelsRouteStaleAnswers` that landed mid-compute
 * left the key unchanged, so a later caller joined a computation that had
 * already read the world the retirement replaced — and the answer it returned
 * was stamped with the NEW generation on completion, which made a pre-change
 * sweep servable as the current one. A joiner must share only a computation
 * belonging to its own generation, and a computation may only stamp the
 * generation it started under.
 */
let inFlight: {
  readonly key: string
  readonly generation: number
  readonly epoch: number
  readonly promise: Promise<unknown>
} | null = null
/**
 * THE BACKGROUND RECOMPUTE THAT IS WAITING ON A GATE (`deferBackgroundCompute`).
 *
 * Keyed by (key, retirement generation) for exactly the reason `inFlight` is:
 * a deferral belongs to the world it was started under. It exists so the
 * renderer's poll — which asks again every time it reads `revalidating: true`,
 * and reads it on every one of those answers because nothing has recomputed
 * yet — produces ONE deferred sweep for the whole wait rather than one per
 * poll. Cleared the moment the gate opens, so the sweep that follows goes
 * through `inFlight` like every other.
 */
let deferredCompute: { readonly key: string; readonly generation: number; readonly epoch: number } | null = null
let snapshotRead: Promise<CodevalancheDesktopModelsRouteSnapshot | null> | null = null

function publishedGenerationOf(key: string, generation: number, epoch: number): string {
  const observedKey = `${key}\0${epoch}`
  let ordinal = publishedKeyOrdinals.get(observedKey)
  if (ordinal === undefined) {
    if (publishedKeyOrdinals.size >= PUBLISHED_KEY_ORDINAL_CAP) publishedKeyOrdinals.clear()
    nextPublishedKeyOrdinal += 1
    ordinal = nextPublishedKeyOrdinal
    publishedKeyOrdinals.set(observedKey, ordinal)
  }
  return `${ordinal}:${generation}`
}

function markPayload(
  payload: unknown,
  servedFrom: CodevalancheDesktopModelsRouteServedFrom,
  revalidating: boolean,
  published: { readonly key: string; readonly generation: number; readonly epoch: number; readonly incomplete: boolean },
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload
  const superseded = published.generation !== authorityGeneration || published.epoch !== observationEpoch
  const connections = (payload as Record<string, unknown>).connections
  const answer = {
    ...(payload as Record<string, unknown>),
    // A known authority change restricts the response itself, including after
    // JSON transport. Keep catalog knowledge and producer bytes unchanged;
    // ordinary incomplete/TTL revalidation alone never revokes readiness.
    ...(superseded && Array.isArray(connections) ? { connections: connections.map(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value
      const row = value as Record<string, unknown>, status = row.status
      if (!status || typeof status !== "object" || Array.isArray(status)) return value
      const observed = status as Record<string, unknown>
      return observed.kind === "runnable" && typeof observed.providerId === "string"
        ? { ...row, status: buildCodevalancheProviderConnectionStale({ providerId: observed.providerId,
          detail: "The connection changed while this model observation was being read." }) } : value
    }) } : {}),
    servedFrom,
    // An incomplete answer is ALWAYS revalidating, whichever door it came
    // through — including a `fresh` inline compute, whose caller asked for the
    // truth and is entitled to know that one provider has not spoken yet.
    revalidating: revalidating || published.incomplete || superseded,
    catalogGeneration: publishedGenerationOf(published.key, published.generation, published.epoch),
  }
  if (superseded) supersededPayloads.add(answer)
  return answer
}

export async function resolveCodevalancheDesktopModelsRouteResponse(input: {
  readonly key: string
  /** An observational caller computes independently and cannot read or replace UI cache/snapshot state. */
  readonly readOnly?: boolean
  /** Captured before this route's first await, so a late old request cannot publish. */
  readonly observationTicket?: number
  readonly fresh: boolean
  readonly now: () => number
  readonly ttlMs?: number
  readonly compute: () => Promise<unknown>
  readonly snapshot?: CodevalancheDesktopModelsRouteSnapshotStore
  readonly onBackgroundError?: (error: unknown) => void
  /**
   * P5: does this payload describe a world that is still being read? See the
   * module comment. Absent means "every answer is complete", which is what
   * every caller before P5 meant.
   */
  readonly incomplete?: (payload: unknown) => boolean
  /**
   * WHEN MAY THE BACKGROUND RECOMPUTE START? Only the stale paths ask; the
   * answer they serve is not affected either way.
   *
   * Returning a falsy value means "now", which is the behaviour every caller
   * had before this parameter existed and the behaviour every caller still has
   * once its gate is open — SYNCHRONOUSLY, so not even a microtask separates
   * the stale answer from the sweep behind it. Returning a promise defers the
   * sweep until it settles, however it settles: a gate that rejects releases
   * the sweep too (the rejection is reported through `onBackgroundError`),
   * because a recompute that never happens is a catalog that stays wrong.
   *
   * This module knows nothing about what the gate is waiting for. The desktop
   * route supplies one that waits for the shell's `studio.interactive` latch
   * with a ceiling; a test supplies a deferred it resolves by hand.
   */
  readonly deferBackgroundCompute?: () => PromiseLike<unknown> | null | undefined
  /**
   * #34: CAN THE READER BE HELD ON THE ANSWER IT IS ABOUT TO BE SERVED?
   * `true` means it cannot — the answer lacks what the reader needs to become
   * ready, and the gate above would wait for a readiness that answer can never
   * produce — so the recompute starts now, joining one already in flight, even
   * when another reader's sweep is parked. A predicate that throws is read as
   * `true`: a sweep too early costs a discovery, one too late cost 20 s of Send.
   */
  readonly bypassDeferral?: (servedPayload: unknown) => boolean
}): Promise<unknown> {
  if (input.readOnly === true) {
    const payload = await input.compute()
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload
    let incomplete = false
    try { incomplete = input.incomplete?.(payload) === true } catch { /* Match the ordinary predicate's conservative fallback. */ }
    return { ...(payload as Record<string, unknown>), servedFrom: "compute", revalidating: incomplete,
      // Content-derived and opaque: no observation ticket, ordinal registry, clock or snapshot mutation.
      catalogGeneration: `readonly:${createHash("sha256").update(input.key).digest("hex")}` }
  }
  const ticket = input.observationTicket
  if (ticket !== undefined && Number.isSafeInteger(ticket) && ticket > 0) {
    if (!beginCodevalancheDesktopModelsRouteObservation(input.key, ticket)) {
      const payload = await input.compute()
      return markPayload(payload, "compute", true, {
        key: input.key, generation: authorityGeneration, epoch: observationEpoch,
        incomplete: true,
      })
    }
  }
  // Accepted before any snapshot I/O. A cold read must not relabel its request
  // with the authority of a newer request that arrived while the read waited.
  const requestGeneration = authorityGeneration
  const requestEpoch = observationEpoch
  const observationCurrent = () => requestGeneration === authorityGeneration && requestEpoch === observationEpoch
  const ttlMs = input.ttlMs ?? CODEVALANCHE_DESKTOP_MODELS_ROUTE_CACHE_TTL_MS
  const isIncomplete = (payload: unknown): boolean => {
    try {
      return input.incomplete?.(payload) === true
    } catch {
      // A predicate that throws must not lose the answer. "Complete" is the
      // conservative reading: the response still stands and the ordinary TTL
      // governs it, exactly as it did before this parameter existed.
      return false
    }
  }

  const startCompute = (): Promise<unknown> => {
    if (inFlight && inFlight.key === input.key && inFlight.generation === requestGeneration
      && inFlight.epoch === requestEpoch) {
      return inFlight.promise
    }
    const startedUnderGeneration = requestGeneration
    const startedUnderEpoch = requestEpoch
    const promise = input.compute().then((payload) => {
      // THE PUBLICATION GUARD. This sweep read the world as it was under
      // `startedUnderGeneration`; a retirement since then says that world is
      // gone. The caller that asked for it still gets it — it asked before the
      // change and an inline `fresh` read must not return nothing — but the
      // cache takes neither the memory entry nor the snapshot, so the answer
      // cannot be replayed to the next reader and cannot overwrite the answer
      // that superseded it.
      if (startedUnderGeneration !== authorityGeneration || startedUnderEpoch !== observationEpoch) return payload
      const stored = { key: input.key, payload, storedAtMs: input.now() }
      cacheEntry = stored
      cacheEntryGeneration = startedUnderGeneration
      cacheEntryIncomplete = isIncomplete(payload)
      if (input.snapshot && !cacheEntryIncomplete) {
        // Best effort: the snapshot is a latency bridge for the next launch,
        // never part of this answer. An INCOMPLETE answer is excluded on
        // purpose — a launch that painted from it would show a short list and
        // then correct it, and it would have overwritten the complete answer
        // the previous run had learned.
        queueSnapshotWrite({
          store: input.snapshot, entry: stored,
          generation: startedUnderGeneration, epoch: startedUnderEpoch,
          onError: input.onBackgroundError,
        })
      }
      return payload
    })
    const entry = { key: input.key, generation: startedUnderGeneration, epoch: startedUnderEpoch, promise }
    inFlight = entry
    const clear = () => {
      if (inFlight === entry) inFlight = null
    }
    promise.then(clear, clear)
    return promise
  }

  /**
   * The stale paths' half of stale-while-revalidate. Identical to
   * `startCompute().catch(...)` when there is no gate or the gate is already
   * open; otherwise the sweep is parked until the gate settles, and at most one
   * sweep is parked per (key, retirement generation). A reader the served
   * answer cannot hold (`bypassDeferral`) is never parked.
   */
  const startBackgroundCompute = (servedPayload: unknown): void => {
    if (!observationCurrent()) return
    const gate = input.deferBackgroundCompute
    const readerCannotWait = (): boolean => {
      try {
        return input.bypassDeferral?.(servedPayload) === true
      } catch {
        return true
      }
    }
    if (!gate || readerCannotWait()) {
      startCompute().catch((error) => input.onBackgroundError?.(error))
      return
    }
    if (deferredCompute && deferredCompute.key === input.key && deferredCompute.generation === authorityGeneration
      && deferredCompute.epoch === observationEpoch) {
      return
    }
    let wait: PromiseLike<unknown> | null | undefined
    try {
      wait = gate()
    } catch (error) {
      // A gate that throws is a gate that is not holding anything. Report it
      // and take the pre-gate path: the catalog is worth more than the gate.
      input.onBackgroundError?.(error)
      wait = null
    }
    if (!wait) {
      startCompute().catch((error) => input.onBackgroundError?.(error))
      return
    }
    const pending = { key: input.key, generation: authorityGeneration, epoch: observationEpoch }
    deferredCompute = pending
    void Promise.resolve(wait)
      .catch((error) => { input.onBackgroundError?.(error) })
      .then(() => {
        if (deferredCompute === pending) deferredCompute = null
        if (pending.generation !== authorityGeneration || pending.epoch !== observationEpoch) return undefined
        // Something else may have read the world while the gate was shut — a
        // `fresh=1` from a Settings mutation is the case that actually happens.
        // A read arriving now would be answered from memory without sweeping,
        // so sweeping here would be a second full discovery for an answer
        // nobody would have asked for. `startCompute`'s own join covers the
        // narrower case of a sweep still in flight.
        if (cacheEntry && cacheEntry.key === pending.key
          && cacheEntryGeneration === authorityGeneration && !cacheEntryIncomplete
          && input.now() - cacheEntry.storedAtMs < ttlMs) {
          return undefined
        }
        return startCompute()
      })
      .catch((error) => input.onBackgroundError?.(error))
  }

  if (input.fresh) {
    // CAPTURED BEFORE THE AWAIT, for the reason the publication guard above
    // exists: a retirement can land while this sweep is out, and reading
    // `authorityGeneration` afterwards would stamp the answer with the
    // generation of a world it never described.
    const startedUnderGeneration = requestGeneration
    const startedUnderEpoch = requestEpoch
    const payload = await startCompute()
    return markPayload(payload, "compute", false, {
      key: input.key,
      generation: startedUnderGeneration,
      epoch: startedUnderEpoch,
      incomplete: isIncomplete(payload),
    })
  }

  const mayServeStale = () => cacheEntryGeneration === authorityGeneration

  // An INCOMPLETE entry is deliberately excluded from this door. It is served
  // below, instantly, through the stale path — which is the one that also starts
  // the recompute that will carry the missing provider's answer. Returning it
  // from here would have pinned the short list for the whole TTL while the
  // provider's models sat unread in the per-provider resource.
  if (cacheEntry && cacheEntry.key === input.key && mayServeStale() && !cacheEntryIncomplete
    && input.now() - cacheEntry.storedAtMs < ttlMs) {
    return markPayload(cacheEntry.payload, "memory", false, {
      key: cacheEntry.key,
      generation: cacheEntryGeneration,
      epoch: observationEpoch,
      incomplete: false,
    })
  }

  // Seed the memory entry from the on-disk snapshot once per process, so a
  // fresh sidecar answers from what the previous run learned.
  if (!cacheEntry && input.snapshot) {
    if (!snapshotRead) {
      snapshotRead = input.snapshot.read().catch(() => null)
    }
    const snapshot = await snapshotRead
    if (observationCurrent() && !cacheEntry && snapshot && snapshot.payload !== undefined && typeof snapshot.key === "string") {
      cacheEntry = { key: snapshot.key, payload: snapshot.payload, storedAtMs: Number(snapshot.storedAtMs) || 0 }
      cacheEntryGeneration = 0
      // A snapshot is a COMPLETE answer by construction: an incomplete one is
      // never written. Stated rather than re-derived, because the predicate
      // belongs to the process that computed the payload, not to the disk.
      cacheEntryIncomplete = false
      if (mayServeStale()) {
        if (cacheEntry.key === input.key && input.now() - cacheEntry.storedAtMs < ttlMs) {
          return markPayload(cacheEntry.payload, "memory", false, {
            key: cacheEntry.key, generation: cacheEntryGeneration, epoch: observationEpoch, incomplete: false,
          })
        }
        startBackgroundCompute(cacheEntry.payload)
        return markPayload(cacheEntry.payload, "stale-snapshot", true, {
          key: cacheEntry.key, generation: cacheEntryGeneration, epoch: observationEpoch, incomplete: false,
        })
      }
    }
  }

  if (cacheEntry && mayServeStale()) {
    // Expired, computed under another key, or incomplete: serve it now, correct
    // it behind.
    const entry = cacheEntry
    const entryIncomplete = cacheEntryIncomplete
    const entryGeneration = cacheEntryGeneration
    startBackgroundCompute(entry.payload)
    return markPayload(entry.payload, "stale-memory", true, {
      key: entry.key, generation: entryGeneration, epoch: observationEpoch, incomplete: entryIncomplete,
    })
  }

  // Nothing known yet (the very first request of a profile): this one waits.
  // Generation captured before the await, as on the `fresh` path above.
  const startedUnderGeneration = requestGeneration
  const startedUnderEpoch = requestEpoch
  const payload = await startCompute()
  return markPayload(payload, "compute", false, {
    key: input.key,
    generation: startedUnderGeneration,
    epoch: startedUnderEpoch,
    incomplete: isIncomplete(payload),
  })
}

export function isCodevalancheDesktopModelsRouteRevalidating(key: string): boolean {
  if (inFlight !== null && inFlight.key === key && inFlight.generation === authorityGeneration
    && inFlight.epoch === observationEpoch) return true
  return deferredCompute !== null && deferredCompute.key === key
    && deferredCompute.generation === authorityGeneration && deferredCompute.epoch === observationEpoch
}

/**
 * Retire every answer computed so far: the next non-fresh read computes
 * rather than replaying one. Call this when THIS process changed something
 * the answer was derived from - a settings write that moved the model
 * authority, an applied credential reload - never merely because a key
 * differs, which is the ordinary stale-while-revalidate case.
 */
export function retireCodevalancheDesktopModelsRouteStaleAnswers(): void {
  authorityGeneration += 1
  observationEpoch += 1
  observationEpochFloorTicket = latestObservationTicket + 1
}

export function resetCodevalancheDesktopModelsRouteCacheForTests(): void {
  authorityGeneration = 0
  latestObservationKey = null
  observationEpoch += 1
  observationEpochFloorTicket = latestObservationTicket + 1
  cacheEntryGeneration = 0
  cacheEntry = null
  cacheEntryIncomplete = false
  inFlight = null
  deferredCompute = null
  snapshotRead = null
  publishedKeyOrdinals.clear()
  nextPublishedKeyOrdinal = 0
}
