import type { CodevalancheDesktopProviderCatalogEntry } from "./codevalancheDesktopProviderCatalogResource.ts"

/** Owner-issued, secret-free binding. Account IDs are opaque references. */
export type CodevalancheDesktopProviderCatalogExplicitScope = {
  readonly connectionId: string
  readonly configRevision: number | null
  readonly credentialRef: { readonly credentialId: string; readonly version: string } | null
  readonly activationId: string | null
  readonly storeEpoch: string
  readonly runtimeRevision: string
  readonly policyId: string
  readonly policyRevision: number
  readonly context: {
    readonly routeId: string
    readonly methodId: string
    readonly environmentId: string
    readonly accountId: string | null
    readonly selectionId: string | null
    readonly scopeId: string
  }
}

export type CodevalancheDesktopCatalogVerificationRequest = {
  readonly intent: "verify" | "defer"
  readonly facet: "catalog" | "authentication" | "execution"
  readonly potentiallyBillable: boolean
  readonly effects: readonly ("network" | "inference")[]
}

export type CodevalancheDesktopCatalogVerificationReceipt = {
  readonly state: "untested" | "checking" | "verified" | "failed" | "inconclusive"
  readonly facet: CodevalancheDesktopCatalogVerificationRequest["facet"] | null
  readonly effects: CodevalancheDesktopCatalogVerificationRequest["effects"]
  readonly observedAtMs: number | null
}

/** A successful catalog fetch alone never proves authentication or execution. */
export type CodevalancheDesktopScopedCatalogProbeResult<T> = (
  | { readonly status: "complete"; readonly value: T }
  | { readonly status: "partial"; readonly value?: T }
  | { readonly status: "facet_only" }
) & { readonly verificationOutcome?: "verified" | "failed" | "inconclusive" }

export type CodevalancheDesktopDescriptiveVerificationContext = CodevalancheDesktopProviderCatalogExplicitScope & {
  readonly providerId: string
  readonly authorityGeneration: string
  readonly observationGeneration: number
}

export type CodevalancheDesktopScopedProviderCatalogEntry<T> = CodevalancheDesktopProviderCatalogEntry<T> & {
  readonly explicitScope: CodevalancheDesktopProviderCatalogExplicitScope
  /** Description of the exact receipt; this is never an admission capability. */
  readonly descriptiveVerificationContext: CodevalancheDesktopDescriptiveVerificationContext
  readonly verification: CodevalancheDesktopCatalogVerificationReceipt
}

type ScopedRead = {
  readonly providerId: string
  readonly explicitScope: CodevalancheDesktopProviderCatalogExplicitScope
  readonly authorityGeneration: string
}
type ScopedObservation = ScopedRead & { readonly ticket: number }

export type CodevalancheDesktopProviderCatalogScopedObservations<T> = {
  /** Capture the full binding before any inventory, credential or probe await. */
  beginScopedObservation(input: ScopedObservation): boolean
  resolveScoped(input: ScopedObservation & {
    readonly budgetMs?: number
    readonly refresh?: boolean
    readonly verification?: CodevalancheDesktopCatalogVerificationRequest
    readonly facetOnly?: boolean
    readonly produce: () => Promise<CodevalancheDesktopScopedCatalogProbeResult<T>>
  }): Promise<CodevalancheDesktopScopedProviderCatalogEntry<T>>
  readScoped(input: ScopedRead): CodevalancheDesktopScopedProviderCatalogEntry<T>
  settledScoped(input: Pick<ScopedRead, "providerId" | "explicitScope">): Promise<void>
  scopedSnapshot(): readonly CodevalancheDesktopScopedProviderCatalogEntry<T>[]
  retireScope(input: { readonly connectionId: string; readonly ticket: number }): boolean
  /** Process-local view generation, separate from provider discovery authority. */
  scopedGeneration(): number
}

function captureScope(scope: CodevalancheDesktopProviderCatalogExplicitScope): CodevalancheDesktopProviderCatalogExplicitScope {
  return Object.freeze({
    connectionId: scope.connectionId, configRevision: scope.configRevision,
    credentialRef: scope.credentialRef === null ? null : Object.freeze({
      credentialId: scope.credentialRef.credentialId, version: scope.credentialRef.version,
    }),
    activationId: scope.activationId, storeEpoch: scope.storeEpoch, runtimeRevision: scope.runtimeRevision,
    policyId: scope.policyId, policyRevision: scope.policyRevision,
    context: Object.freeze({
      routeId: scope.context.routeId, methodId: scope.context.methodId,
      environmentId: scope.context.environmentId, accountId: scope.context.accountId,
      selectionId: scope.context.selectionId, scopeId: scope.context.scopeId,
    }),
  })
}

function untested(): CodevalancheDesktopCatalogVerificationReceipt {
  return Object.freeze({ state: "untested", facet: null, effects: Object.freeze([]), observedAtMs: null })
}

/** A slice of the existing resource, never a second singleton or vendor cache. */
export function createCodevalancheDesktopProviderCatalogScopedObservations<T>(options: {
  readonly ttlMs: number
  readonly budgetMs: number
  readonly now: () => number
}): CodevalancheDesktopProviderCatalogScopedObservations<T> & { resetScopedObservations(): void } {
  type Authority = ScopedObservation & {
    readonly scopeKey: string
    readonly token: number
    known: { readonly value: T; readonly observedAtMs: number } | null
    failure: string | null
    partial: boolean
    verification: CodevalancheDesktopCatalogVerificationReceipt
  }
  const active = new Map<string, Authority>()
  const latestTicket = new Map<string, number>()
  const retiredThrough = new Map<string, number>()
  const inFlight = new Map<string, { readonly token: number; readonly scopeKey: string; readonly providerId: string; readonly promise: Promise<void>; readonly facetOnly: boolean }>()
  let nextToken = 0
  let generation = 0

  function capture(input: ScopedRead): ScopedRead {
    return {
      providerId: input.providerId, authorityGeneration: input.authorityGeneration,
      explicitScope: captureScope(input.explicitScope),
    }
  }

  function exact(authority: Authority | undefined, input: ScopedRead): authority is Authority {
    return authority?.providerId === input.providerId
      && authority.authorityGeneration === input.authorityGeneration
      && authority.scopeKey === JSON.stringify(input.explicitScope)
  }

  function beginScopedObservation(input: ScopedObservation): boolean {
    const captured = capture(input)
    const connectionId = captured.explicitScope.connectionId
    if (!Number.isSafeInteger(input.ticket) || input.ticket <= (retiredThrough.get(connectionId) ?? 0)) return false
    const latest = latestTicket.get(connectionId) ?? 0
    if (input.ticket < latest) return false
    const current = active.get(connectionId)
    if (input.ticket === latest) return exact(current, captured) && current.ticket === input.ticket
    const sameBinding = exact(current, captured)
    latestTicket.set(connectionId, input.ticket)
    active.set(connectionId, {
      ...captured, ticket: input.ticket, scopeKey: JSON.stringify(captured.explicitScope), token: ++nextToken,
      known: sameBinding ? current.known : null,
      failure: sameBinding ? current.failure : null,
      partial: sameBinding && current.partial,
      verification: untested(),
    })
    generation += 1
    return true
  }

  function publish(input: ScopedRead, expectedToken?: number): CodevalancheDesktopScopedProviderCatalogEntry<T> {
    const candidate = active.get(input.explicitScope.connectionId)
    const authority = exact(candidate, input) && (expectedToken === undefined || candidate.token === expectedToken)
      ? candidate : undefined
    const known = authority?.known
    const error = authority?.failure ?? null
    const pending = inFlight.get(input.explicitScope.connectionId)
    const checking = authority !== undefined && pending?.token === authority.token && !pending.facetOnly
    const state = known
      ? error || authority.partial || checking || known.observedAtMs + options.ttlMs <= options.now() ? "stale" : "fresh"
      : error ? "error" : "loading"
    return {
      providerId: input.providerId, authorityGeneration: input.authorityGeneration,
      explicitScope: input.explicitScope, state, value: known?.value ?? null,
      error, observedAtMs: known?.observedAtMs ?? null,
      descriptiveVerificationContext: Object.freeze({
        ...input.explicitScope, providerId: input.providerId, authorityGeneration: input.authorityGeneration,
        observationGeneration: authority?.ticket ?? 0,
      }),
      verification: authority?.verification ?? untested(),
    }
  }

  async function resolveScoped(input: ScopedObservation & {
    readonly budgetMs?: number
    readonly refresh?: boolean
    readonly verification?: CodevalancheDesktopCatalogVerificationRequest
    readonly facetOnly?: boolean
    readonly produce: () => Promise<CodevalancheDesktopScopedCatalogProbeResult<T>>
  }): Promise<CodevalancheDesktopScopedProviderCatalogEntry<T>> {
    // Copy every dependency synchronously. Neither the caller nor a later
    // activation can relabel the eventual observation under another binding.
    const captured = capture(input)
    const facetOnly = input.facetOnly === true
    if (!beginScopedObservation({ ...captured, ticket: input.ticket })) return publish(captured, -1)
    const connectionId = captured.explicitScope.connectionId
    const authority = active.get(connectionId)!
    const verification = input.verification ? Object.freeze({
      intent: input.verification.intent, facet: input.verification.facet,
      potentiallyBillable: input.verification.potentiallyBillable,
      effects: Object.freeze(input.verification.effects.filter((effect) => effect === "network" || effect === "inference")),
    }) : undefined
    if (verification?.intent === "defer"
      || (verification?.potentiallyBillable && verification.intent !== "verify")) return publish(captured, authority.token)
    const fresh = authority.known && !authority.failure && !authority.partial
      && authority.known.observedAtMs + options.ttlMs > options.now()
    if (fresh && !input.refresh && verification?.intent !== "verify") return publish(captured, authority.token)

    let operation = inFlight.get(connectionId)?.token === authority.token ? inFlight.get(connectionId)!.promise : undefined
    if (!operation) {
      const token = authority.token
      if (verification?.intent === "verify") authority.verification = Object.freeze({
        state: "checking", facet: verification.facet, effects: verification.effects, observedAtMs: null,
      })
      generation += 1
      operation = Promise.resolve().then(input.produce).then((result) => {
        if (active.get(connectionId)?.token !== token) return
        if (result.status !== "complete" && result.status !== "partial" && result.status !== "facet_only") throw new Error("invalid_probe_result")
        if (facetOnly && result.status !== "facet_only") throw new Error("invalid_facet_probe_result")
        if (result.status === "complete") authority.known = { value: result.value, observedAtMs: options.now() }
        if (result.status !== "facet_only") {
          authority.partial = result.status === "partial"
          authority.failure = null
        }
        if (verification?.intent === "verify") authority.verification = Object.freeze({
          state: result.verificationOutcome === "verified" || result.verificationOutcome === "failed"
            ? result.verificationOutcome : "inconclusive",
          facet: verification.facet, effects: verification.effects, observedAtMs: options.now(),
        })
        generation += 1
      }).catch(() => {
        if (active.get(connectionId)?.token !== token) return
        // Never publish a vendor error, key, command line or raw process output.
        if (!facetOnly) authority.failure = "provider_catalog_probe_failed"
        if (verification?.intent === "verify") authority.verification = Object.freeze({
          state: "failed", facet: verification.facet, effects: verification.effects, observedAtMs: options.now(),
        })
        generation += 1
      }).finally(() => {
        if (inFlight.get(connectionId)?.promise === operation) inFlight.delete(connectionId)
      })
      inFlight.set(connectionId, { token, scopeKey: authority.scopeKey, providerId: captured.providerId, promise: operation, facetOnly })
    }
    const budgetMs = input.budgetMs ?? options.budgetMs
    if (budgetMs <= 0) return publish(captured, authority.token)
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([operation, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs)
      if (typeof timer === "object" && timer && "unref" in timer) timer.unref()
    })])
    if (timer) clearTimeout(timer)
    return publish(captured, authority.token)
  }

  return {
    beginScopedObservation, resolveScoped,
    readScoped: (input) => publish(capture(input)),
    async settledScoped(input) {
      const captured = captureScope(input.explicitScope)
      const pending = inFlight.get(captured.connectionId)
      if (pending?.providerId === input.providerId && pending.scopeKey === JSON.stringify(captured)) await pending.promise
    },
    scopedSnapshot: () => [...active.values()].map((authority) => publish(authority)),
    retireScope(input) {
      const latest = latestTicket.get(input.connectionId) ?? 0
      if (!Number.isSafeInteger(input.ticket) || input.ticket <= 0 || input.ticket < latest
        || input.ticket <= (retiredThrough.get(input.connectionId) ?? 0)) return false
      latestTicket.set(input.connectionId, input.ticket)
      retiredThrough.set(input.connectionId, input.ticket)
      active.delete(input.connectionId)
      inFlight.delete(input.connectionId)
      generation += 1
      return true
    },
    scopedGeneration: () => generation,
    resetScopedObservations() {
      for (const [connectionId, ticket] of latestTicket) retiredThrough.set(connectionId, ticket)
      active.clear()
      inFlight.clear()
      generation += 1
    },
  }
}
