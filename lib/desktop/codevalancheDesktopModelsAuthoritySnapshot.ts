/**
 * WHAT THE MODELS AUTHORITY LAST SAID, FOR EVERY SURFACE THAT ASKS - lot D9
 * (mandate 2026-09-13), closing P5's partial acceptance.
 *
 * THE GAP THIS FILLS. The host has published `providerCatalogs` - one state per
 * provider, fresh / stale / loading / error, under an authority generation -
 * since lane L4, and since 4B.1 the composer's picker reads them. Settings read
 * nothing: its provider cards were drawn from the settings document plus the
 * credential refs, so a provider whose catalog had failed still said
 * "Connected" on the card while the picker beside it had nothing to offer. Two
 * surfaces, one machine, two answers.
 *
 * WHY A SNAPSHOT AND NOT A SECOND FETCH. The obvious repair - have Settings ask
 * the models route itself - is the wrong one twice over: it doubles the egress
 * a provider probe causes, and two independent readers of the same authority
 * can still disagree, which is the defect. So there is ONE reader (the models
 * client every surface already calls) and this is where its answer is left.
 * Settings subscribes; it never asks.
 *
 * MONOTONIC BY READ, NOT BY GENERATION. Two model reads can be in flight at
 * once - the composer's revalidation poll and a Settings-triggered fresh read -
 * and the slower one can land last while describing an OLDER world. The
 * authority's own `catalogGeneration` cannot order them on its own: it is a
 * per-process ordinal, so a restarted sidecar legitimately starts counting
 * again and a generation-ordered store would then refuse every answer forever.
 * The order that is always true on this side is the order the reads were
 * STARTED in, so each read takes a ticket and a lower ticket never overwrites a
 * higher one. The generation still travels, because it is what lets a person
 * compare the Settings card and the composer on the same answer.
 *
 * A FAILED READ NEVER DISCARDS A KNOWN CATALOG. Exactly rule 1 of the
 * per-provider resource, and for the same reason: a transport failure has not
 * removed a provider's models, and publishing an empty list reads on screen as
 * "this provider has no models" - a different and false statement. A read that
 * did not answer records its reason beside the last answer that did.
 *
 * PRESENTATION ONLY. Nothing here grants, withholds or selects anything: what
 * can run stays the resolved selection's and the readiness rules' answer.
 */

import type { CodevalancheChatModelsResponse } from "../../app/studio/_components/codevalancheStudioChatModelsResponse.ts"

type CodevalancheDesktopModelsAuthorityProviderState = {
  readonly providerId: string
  /**
   * The host's per-provider catalog verdict, or `null` when the host published
   * no entry for this provider. `null` is not "fine": it is "the host did not
   * say", which the renderer must not turn into a claim of its own.
   */
  readonly catalogState: "fresh" | "stale" | "loading" | "error" | null
  readonly catalogError: string | null
  /** Models this provider offers that the host says can actually run. */
  readonly runnableModelCount: number
}

export type CodevalancheDesktopModelsAuthoritySnapshot = {
  /** The ticket of the read that produced this snapshot. Only ever increases. */
  readonly readSeq: number
  readonly observedAtMs: number
  /** The host's world token for this answer, or null when it published none. */
  readonly generation: string | null
  readonly providers: readonly CodevalancheDesktopModelsAuthorityProviderState[]
  /** Runnable model identities verified by live discovery, never the static fallback. */
  readonly liveModels?: readonly CodevalancheDesktopModelsAuthorityLiveModel[]
  /** The same mapped presentation answer returned by the existing models client. */
  readonly presentation?: CodevalancheChatModelsResponse
  /** The host's own reason for an answer it degraded, verbatim. */
  readonly fallbackReason: string | null
  /** Why the most recent read produced no answer at all. Null when it did. */
  readonly answerError: string | null
}

type CodevalancheDesktopModelsAuthorityLiveModel = {
  readonly id: string
  readonly label: string
  readonly providerId: string
  readonly connectionId?: string
}

/** The authority answer, reduced to the fields this snapshot is derived from. */
export type CodevalancheDesktopModelsAuthorityAnswer = {
  readonly catalogModels?: CodevalancheDesktopModelsAuthorityAnswer["models"]
  readonly models?: readonly {
    readonly id?: string
    readonly label?: string
    readonly provider?: string
    readonly providerStatus?: string
    readonly isStaticPlaceholder?: boolean
    readonly source?: string
    readonly modelChoice?: { readonly connectionId?: string }
  }[]
  readonly providerCatalogs?: readonly {
    readonly providerId: string
    readonly state: "fresh" | "stale" | "loading" | "error"
    readonly error: string | null
    readonly modelCount: number
  }[] | null
}

function projectCodevalancheDesktopModelsAuthorityLiveModels(
  answer: CodevalancheDesktopModelsAuthorityAnswer,
): readonly CodevalancheDesktopModelsAuthorityLiveModel[] {
  const seen = new Set<string>()
  return [...(answer.models ?? []), ...(answer.catalogModels ?? [])].flatMap((model) => {
    const id = typeof model.id === "string" ? model.id.trim() : ""
    const label = typeof model.label === "string" ? model.label.trim() : ""
    const providerId = typeof model.provider === "string" ? model.provider.trim() : ""
    if (!id || !label || !providerId || model.source !== "live-discovery" || !isRunnableAuthorityModel(model)) return []
    const connectionId = model.modelChoice?.connectionId?.trim()
    const key = JSON.stringify([providerId, connectionId ?? null, id])
    if (seen.has(key)) return []
    seen.add(key)
    return [{ id, label, providerId, ...(connectionId ? { connectionId } : {}) }]
  })
}

export function listCodevalancheDesktopLiveModelVisibilityOptions(
  snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null,
  providerId: string,
  isHidden: (modelId: string) => boolean,
  connectionId?: string,
): readonly { readonly id: string; readonly label: string; readonly visible: boolean }[] {
  if (!snapshot || snapshot.answerError) return []
  if (snapshot.providers.find((provider) => provider.providerId === providerId)?.catalogState !== "fresh") return []
  return (snapshot.liveModels ?? [])
    .filter((model) => model.providerId === providerId && (!connectionId || model.connectionId === connectionId))
    .map((model) => ({ id: model.id, label: model.label, visible: !isHidden(model.id) }))
}

/**
 * RUNNABLE, not merely listed. `providerStatus === "ready"` is the host's own
 * word for "this option has a credential and a runtime behind it", and a static
 * placeholder is a setup affordance rather than a model - the same two
 * conditions the composer's local-model admission uses, so the count on the
 * card is the count the picker would offer.
 */
function isRunnableAuthorityModel(model: {
  readonly providerStatus?: string
  readonly isStaticPlaceholder?: boolean
}): boolean {
  return model.providerStatus === "ready" && model.isStaticPlaceholder !== true
}

function projectCodevalancheDesktopModelsAuthorityProviders(
  answer: CodevalancheDesktopModelsAuthorityAnswer,
): readonly CodevalancheDesktopModelsAuthorityProviderState[] {
  const runnable = new Map<string, number>()
  const seen: string[] = []
  for (const model of answer.models ?? []) {
    const providerId = typeof model.provider === "string" ? model.provider.trim() : ""
    if (!providerId) continue
    if (!runnable.has(providerId)) {
      runnable.set(providerId, 0)
      seen.push(providerId)
    }
    if (isRunnableAuthorityModel(model)) runnable.set(providerId, (runnable.get(providerId) ?? 0) + 1)
  }
  const catalogs = new Map((answer.providerCatalogs ?? []).map((entry) => [entry.providerId, entry]))
  for (const providerId of catalogs.keys()) {
    if (!runnable.has(providerId)) {
      runnable.set(providerId, 0)
      seen.push(providerId)
    }
  }
  return seen.map((providerId) => {
    const catalog = catalogs.get(providerId)
    return {
      providerId,
      catalogState: catalog?.state ?? null,
      catalogError: catalog?.error ?? null,
      runnableModelCount: runnable.get(providerId) ?? 0,
    }
  })
}

function mergeCodevalancheDesktopModelsAuthoritySnapshot(
  current: CodevalancheDesktopModelsAuthoritySnapshot | null,
  incoming: CodevalancheDesktopModelsAuthoritySnapshot,
): CodevalancheDesktopModelsAuthoritySnapshot {
  if (current && incoming.readSeq <= current.readSeq) return current
  if (incoming.answerError === null) return incoming
  if (!current) return incoming
  // The read failed. Keep everything the last answer that spoke established -
  // its providers, its generation, the moment it was observed - and record only
  // that the newest attempt did not answer, with its reason.
  return {
    readSeq: incoming.readSeq,
    observedAtMs: current.observedAtMs,
    generation: current.generation,
    providers: current.providers,
    liveModels: current.liveModels,
    presentation: current.presentation,
    fallbackReason: current.fallbackReason,
    answerError: incoming.answerError,
  }
}

type ModelsAuthorityState = {
  latestSnapshot: CodevalancheDesktopModelsAuthoritySnapshot | null
  nextReadSeq: number
  listeners: Set<() => void>
  profileScope?: string | null
  minimumReadSeq?: number
}
const MODELS_AUTHORITY_KEY = Symbol.for("codevalanche.models-authority.snapshot.v1")
const modelsAuthorityGlobals = globalThis as typeof globalThis & { [key: symbol]: ModelsAuthorityState | undefined }
const modelsAuthority = modelsAuthorityGlobals[MODELS_AUTHORITY_KEY] ??= { latestSnapshot: null, nextReadSeq: 0, listeners: new Set() }

/** Presentation boundary only: a different Settings identity may never inherit account labels. */
export function bindCodevalancheDesktopModelsAuthorityProfileScope(scope: string | null): void {
  if ((modelsAuthority.profileScope ?? null) === scope) return
  modelsAuthority.profileScope = scope
  modelsAuthority.minimumReadSeq = modelsAuthority.nextReadSeq + 1
  modelsAuthority.latestSnapshot = null
  for (const listener of modelsAuthority.listeners) listener()
}
export function readCodevalancheDesktopModelsAuthorityProfileScope(): string | null {
  return modelsAuthority.profileScope ?? null
}

/**
 * Take a ticket for a read that is ABOUT to start. Taken before the request so
 * two overlapping reads are ordered by when they were asked, not by when they
 * happened to come back.
 */
export function beginCodevalancheDesktopModelsAuthorityRead(): number {
  modelsAuthority.nextReadSeq += 1
  return modelsAuthority.nextReadSeq
}

export function publishCodevalancheDesktopModelsAuthorityRead(input: {
  readonly readSeq: number
  readonly answer: CodevalancheDesktopModelsAuthorityAnswer
  readonly generation: string | null
  readonly fallbackReason: string | null
  readonly answerError: string | null
  readonly presentation?: CodevalancheChatModelsResponse
  readonly now?: () => number
}): void {
  if (input.readSeq < (modelsAuthority.minimumReadSeq ?? 0)) return
  const previous = modelsAuthority.latestSnapshot
  const merged = mergeCodevalancheDesktopModelsAuthoritySnapshot(previous, {
    readSeq: input.readSeq,
    observedAtMs: (input.now ?? Date.now)(),
    generation: input.generation,
    providers: input.answerError === null
      ? projectCodevalancheDesktopModelsAuthorityProviders(input.answer)
      : [],
    liveModels: input.answerError === null
      ? projectCodevalancheDesktopModelsAuthorityLiveModels(input.answer)
      : [],
    ...(input.answerError === null && input.presentation ? { presentation: input.presentation } : {}),
    fallbackReason: input.fallbackReason,
    answerError: input.answerError,
  })
  if (merged === previous) return
  modelsAuthority.latestSnapshot = merged
  for (const listener of modelsAuthority.listeners) listener()
}

export function readCodevalancheDesktopModelsAuthoritySnapshot():
CodevalancheDesktopModelsAuthoritySnapshot | null {
  return modelsAuthority.latestSnapshot
}

export function subscribeCodevalancheDesktopModelsAuthoritySnapshot(listener: () => void): () => void {
  modelsAuthority.listeners.add(listener)
  return () => {
    modelsAuthority.listeners.delete(listener)
  }
}

/** Test seam: forgets the last answer and every ticket issued for it. */
export function __resetCodevalancheDesktopModelsAuthoritySnapshotForTests(): void {
  modelsAuthority.latestSnapshot = null
  modelsAuthority.nextReadSeq = 0
  modelsAuthority.profileScope = null
  modelsAuthority.minimumReadSeq = 0
  modelsAuthority.listeners.clear()
}
