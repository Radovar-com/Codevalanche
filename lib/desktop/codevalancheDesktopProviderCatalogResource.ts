/**
 * ONE RESULT PER PROVIDER — Lot 4 / 4B.1.
 *
 * WHAT IT REPLACES. The models route computes the whole catalog in one
 * `compute`, and the states and the authority generation that
 * `codevalancheDesktopModelsRouteCache.ts` already tracks apply to that whole
 * answer. So a provider that refuses to answer marks the entire response
 * degraded, and no provider can be published before the slowest one — even
 * though the three local endpoints are three unrelated machines' worth of "is
 * anything listening on this port" and share nothing but a route.
 *
 * WHAT THIS IS. A per-provider entry carrying its own state, its own error and
 * the authority generation it was observed under:
 *
 * - `fresh`   — observed under the current generation, inside the TTL.
 * - `stale`   — a known catalog whose refresh failed, or whose TTL elapsed. The
 *               value is STILL THERE, with the error beside it.
 * - `loading` — nothing known yet and the probe exceeded its budget. The probe
 *               keeps running; this reader simply does not wait for it.
 * - `error`   — the probe failed and nothing was ever known.
 *
 * TWO RULES THAT ARE ABOUT CORRECTNESS, NOT SPEED.
 *
 * 1. A FAILED REFRESH NEVER DISCARDS A KNOWN CATALOG. A provider that is briefly
 *    unreachable has not stopped having models, and publishing an empty list for
 *    it reads on screen as "this provider has no models" — a different and false
 *    statement. `error` is therefore only ever reported when nothing was known.
 *
 * 2. A CHANGED AUTHORITY GENERATION DOES DISCARD IT. That value described a
 *    credential, a binary or a setting that is no longer in force. Keeping it as
 *    `stale` after a key was revoked would be exactly the failure the
 *    revoked-credential acceptance forbids: a list that still offers what can no
 *    longer run.
 *
 * THE BUDGET IS NOT A TIMEOUT. Exceeding it does not cancel the probe and does
 * not mark the provider failed — it only stops THIS reader waiting, so the
 * providers that did answer can be published. The probe's own timeout is the
 * probe's business.
 */

import {
  createCodevalancheDesktopProviderCatalogScopedObservations,
  type CodevalancheDesktopProviderCatalogScopedObservations,
} from "./codevalancheDesktopProviderCatalogScopedObservations.ts"
export type {
  CodevalancheDesktopProviderCatalogExplicitScope,
  CodevalancheDesktopCatalogVerificationRequest,
  CodevalancheDesktopCatalogVerificationReceipt,
  CodevalancheDesktopScopedCatalogProbeResult,
  CodevalancheDesktopDescriptiveVerificationContext,
  CodevalancheDesktopScopedProviderCatalogEntry,
} from "./codevalancheDesktopProviderCatalogScopedObservations.ts"

type CodevalancheDesktopProviderCatalogState = "fresh" | "stale" | "loading" | "error"

export type CodevalancheDesktopProviderCatalogEntry<T> = {
  readonly providerId: string
  readonly state: CodevalancheDesktopProviderCatalogState
  /** The generation this value was observed under, or the one asked for. */
  readonly authorityGeneration: string
  readonly value: T | null
  readonly error: string | null
  readonly observedAtMs: number | null
}

export type CodevalancheDesktopProviderCatalogResource<T, ScopedT = T> = CodevalancheDesktopProviderCatalogScopedObservations<ScopedT> & {
  /** Claim this request's observed authority before inventory or other awaits. */
  beginObservation(input: {
    readonly providerId: string
    readonly authorityGeneration: string
    readonly ticket: number
  }): boolean
  resolve(input: {
    readonly providerId: string
    readonly authorityGeneration: string
    readonly ticket?: number
    /** How long this reader will wait before publishing `loading`. */
    readonly budgetMs?: number
    readonly produce: () => Promise<T>
  }): Promise<CodevalancheDesktopProviderCatalogEntry<T>>
  /** Awaits a provider's in-flight probe, if any. For tests and for background joins. */
  settled(providerId: string): Promise<void>
  snapshot(): readonly CodevalancheDesktopProviderCatalogEntry<T>[]
  reset(): void
}

const CODEVALANCHE_DESKTOP_PROVIDER_CATALOG_TTL_MS = 60_000
/**
 * The default wait. Matches the local-discovery probe timeout the models route
 * already uses, so nothing waits LONGER than it did; the difference is that
 * exceeding it now publishes the other providers instead of degrading them all.
 */
const CODEVALANCHE_DESKTOP_PROVIDER_CATALOG_BUDGET_MS = 3_000

/**
 * Whether a provider's state is a DECISION about that provider. `fresh`,
 * `stale` and `error` are all decided — a list, an older list, or a refusal.
 * `loading` is the one state that says "ask again": nothing is known yet and a
 * probe is still running. A consumer that must know whether the catalog is
 * complete asks this rather than re-listing the state words.
 *
 * Takes a plain string on purpose. Both readers — the route's own payload
 * predicate and the renderer's — classify a state word that arrived over the
 * wire or off a JSON payload, where an unknown word is possible; an unknown
 * word is treated as decided, so a host this build does not understand can
 * never make the renderer poll forever.
 */
export function isCodevalancheDesktopProviderCatalogSettled(state: string): boolean {
  return state !== "loading"
}


/**
 * THE ENGINE CODEVALANCHE STARTS ITSELF IS NOT AN OPTIONAL SOURCE.
 *
 * `creator-local` is the one local provider whose process the app owns. When its
 * probe failed (`error`, or a `stale` list that came with an error) the answer
 * is `mixed`, not `fallback`, because the cloud rows survived, so it used to be
 * a resting place: held 30 s in memory, written to the snapshot the next launch
 * paints from, and never polled again by the renderer. QA, Windows, 1.1.19:
 * four boot probes refused (the engine was not started yet), and the picker
 * showed no local model until something else happened to ask again, while the
 * installed Gemma 4 and LFM2.5 sat in the engine. A failed read of OUR engine is
 * a read to repeat, not an answer to keep. The renderer's poll is bounded
 * (`STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS`), so an engine that can
 * never start costs a bounded number of asks, not a loop.
 *
 * An external endpoint the user left enabled and did not start (LM Studio,
 * OpenAI-compatible) is deliberately NOT covered; see
 * `codevalancheDesktopProviderDegradationDegradesCatalog`.
 */
export function codevalancheDesktopModelsAnswerLacksOwnLocalEngine(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false
  const catalogs = (payload as { readonly providerCatalogs?: unknown }).providerCatalogs
  if (!Array.isArray(catalogs)) return false
  return catalogs.some((entry) => {
    if (!entry || typeof entry !== "object") return false
    const row = entry as { readonly providerId?: unknown; readonly state?: unknown; readonly error?: unknown }
    if (row.providerId !== "creator-local") return false
    return row.state === "error" || (row.state === "stale" && typeof row.error === "string" && row.error.length > 0)
  })
}

function describeFailure(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return "provider_catalog_probe_failed"
}

export function createCodevalancheDesktopProviderCatalogResource<T, ScopedT = T>(
  options: { readonly ttlMs?: number; readonly now?: () => number } = {},
): CodevalancheDesktopProviderCatalogResource<T, ScopedT> {
  const ttlMs = options.ttlMs ?? CODEVALANCHE_DESKTOP_PROVIDER_CATALOG_TTL_MS
  const now = options.now ?? Date.now
  const { resetScopedObservations, ...scopedObservations } = createCodevalancheDesktopProviderCatalogScopedObservations<ScopedT>({
    ttlMs, now, budgetMs: CODEVALANCHE_DESKTOP_PROVIDER_CATALOG_BUDGET_MS,
  })

  type Known = {
    readonly value: T
    readonly observedAtMs: number
    readonly authorityGeneration: string
  }
  const known = new Map<string, Known>()
  const failures = new Map<string, string>()
  // A token belongs to one authority transition, even if a key later repeats.
  const active = new Map<string, { generation: string; token: number; ticket: number | null; floorTicket: number }>()
  const latestTicket = new Map<string, number>()
  const retiredThrough = new Map<string, number>()
  const inFlight = new Map<string, { token: number; promise: Promise<void> }>()
  let nextToken = 0

  function beginObservation(input: { providerId: string; authorityGeneration: string; ticket: number }): boolean {
    if (!Number.isSafeInteger(input.ticket) || input.ticket <= 0) return false
    if (input.ticket <= (retiredThrough.get(input.providerId) ?? 0)) return false
    const current = active.get(input.providerId)
    const latest = latestTicket.get(input.providerId) ?? 0
    if (input.ticket < latest) return current?.generation === input.authorityGeneration
      && input.ticket >= current.floorTicket
    if (input.ticket === latest && current?.ticket === latest
      && current.generation !== input.authorityGeneration) return false
    latestTicket.set(input.providerId, input.ticket)
    if (!current || current.generation !== input.authorityGeneration) {
      active.set(input.providerId, {
        generation: input.authorityGeneration, token: ++nextToken, ticket: input.ticket,
        floorTicket: latest + 1,
      })
      known.delete(input.providerId)
      failures.delete(input.providerId)
    } else {
      current.ticket = input.ticket
    }
    return true
  }

  function publish(
    providerId: string,
    authorityGeneration: string,
    nowMs: number,
  ): CodevalancheDesktopProviderCatalogEntry<T> {
    const current = active.get(providerId)?.generation === authorityGeneration
    const entry = current ? known.get(providerId) : undefined
    const error = current ? failures.get(providerId) ?? null : null
    if (!entry || entry.authorityGeneration !== authorityGeneration) {
      return {
        providerId,
        authorityGeneration,
        state: error ? "error" : "loading",
        value: null,
        error,
        observedAtMs: null,
      }
    }
    const expired = entry.observedAtMs + ttlMs <= nowMs
    return {
      providerId,
      authorityGeneration,
      state: error || expired ? "stale" : "fresh",
      value: entry.value,
      error,
      observedAtMs: entry.observedAtMs,
    }
  }

  function startProbe(
    providerId: string,
    authorityGeneration: string,
    token: number,
    produce: () => Promise<T>,
  ): Promise<void> {
    const existing = inFlight.get(providerId)
    if (existing?.token === token) return existing.promise
    const operation = produce()
      .then((value) => {
        if (active.get(providerId)?.token !== token) return
        known.set(providerId, { value, observedAtMs: now(), authorityGeneration })
        failures.delete(providerId)
      })
      .catch((error) => {
        if (active.get(providerId)?.token !== token) return
        // Recorded, never thrown onward: a provider's refusal is a state of that
        // provider, not a failure of the request that asked about it.
        failures.set(providerId, describeFailure(error))
      })
      .finally(() => {
        if (inFlight.get(providerId)?.promise === operation) inFlight.delete(providerId)
      })
    inFlight.set(providerId, { token, promise: operation })
    return operation
  }

  async function resolve(input: {
    readonly providerId: string
    readonly authorityGeneration: string
    readonly ticket?: number
    readonly budgetMs?: number
    readonly produce: () => Promise<T>
  }): Promise<CodevalancheDesktopProviderCatalogEntry<T>> {
    const budgetMs = input.budgetMs ?? CODEVALANCHE_DESKTOP_PROVIDER_CATALOG_BUDGET_MS
    const nowMs = now()
    if (input.ticket !== undefined
      && !beginObservation({ providerId: input.providerId, authorityGeneration: input.authorityGeneration,
        ticket: input.ticket })) return publish(input.providerId, input.authorityGeneration, nowMs)
    let authority = active.get(input.providerId)
    if (!authority || authority.generation !== input.authorityGeneration) {
      // A ticketed reader whose generation was retired must not reopen it.
      if (latestTicket.has(input.providerId) && (input.ticket !== undefined || authority)) {
        return publish(input.providerId, input.authorityGeneration, nowMs)
      }
      // The value described an authority that is no longer in force. Dropping it
      // BEFORE the probe is what makes a revoked credential unable to be served
      // as `stale`.
      authority = { generation: input.authorityGeneration, token: ++nextToken, ticket: null, floorTicket: 0 }
      active.set(input.providerId, authority)
      known.delete(input.providerId)
      failures.delete(input.providerId)
    }
    const current = known.get(input.providerId)
    const isFresh = current
      && current.authorityGeneration === input.authorityGeneration
      && current.observedAtMs + ttlMs > nowMs
      && !failures.has(input.providerId)
    if (isFresh) return publish(input.providerId, input.authorityGeneration, nowMs)

    const probe = startProbe(input.providerId, input.authorityGeneration, authority.token, input.produce)
    if (budgetMs <= 0) {
      // Deliberately not awaited. The probe continues; this reader publishes what
      // is known now so the providers that answered are not held behind it.
      return publish(input.providerId, input.authorityGeneration, now())
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      probe,
      new Promise<void>((resolveRace) => {
        timer = setTimeout(resolveRace, budgetMs)
        // A pending budget timer must not keep a Node process alive on its own:
        // the probe is the work, this is only a stopwatch.
        if (typeof timer === "object" && timer && "unref" in timer) timer.unref()
      }),
    ])
    if (timer) clearTimeout(timer)
    return publish(input.providerId, input.authorityGeneration, now())
  }

  return {
    ...scopedObservations,
    beginObservation,
    resolve,
    async settled(providerId) {
      await inFlight.get(providerId)?.promise
    },
    snapshot: () => {
      const nowMs = now()
      // A PROBE STILL IN FLIGHT IS THE ONE STATE A READER MOST NEEDS. The
      // snapshot listed only providers with a known value or a recorded failure,
      // so the provider that had exceeded its budget — the slow one, the reason
      // the others were published early — was missing from the snapshot
      // entirely. A renderer reading it could say "stale" and "failed" but never
      // "still loading", which is exactly the row that explains why a catalog
      // looks short.
      return [...active.keys()].map((providerId) => publish(
        providerId,
        active.get(providerId)!.generation,
        nowMs,
      ))
    },
    reset() {
      resetScopedObservations()
      for (const [providerId, ticket] of latestTicket) retiredThrough.set(providerId, ticket)
      known.clear()
      failures.clear()
      active.clear()
      inFlight.clear()
    },
  }
}
