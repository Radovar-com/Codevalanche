import { ModelTags, TagRow } from "../../generated/contracts/engine-views.ts"
/**
 * codevalancheDesktopLocalModelDiscovery.ts
 *
 * Pure helpers for Codevalanche Desktop local AI model discovery.
 *
 * Rules:
 * - No fetch/network calls. These helpers only build request descriptors
 *   and parse response payloads supplied by the caller.
 * - No side effects.
 * - Pure and fully testable without a running server.
 */

import { formatCodevalancheLocalModelDisplayName } from "./codevalancheLocalModelDisplayName.ts"
import {
  assertCodevalancheDesktopLocalEngineWireDialectHandled,
  readCodevalancheDesktopLocalEngineWireDialect,
} from "./codevalancheDesktopLocalEngineWireDialect.ts"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Provider ids that support local (offline) model discovery. */
const CODEVALANCHE_DESKTOP_MODEL_DISCOVERY_PROVIDER_IDS = [
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
] as const

export type CodevalancheDesktopModelDiscoveryProvider =
  (typeof CODEVALANCHE_DESKTOP_MODEL_DISCOVERY_PROVIDER_IDS)[number]

/**
 * A model discovered from a local AI provider endpoint.
 * Always offline-capable, never requires an API key.
 */
export type CodevalancheDesktopDiscoveredModel = {
  /** Namespaced model id, e.g. "creator-local:llama3.2" */
  id: string
  /** Raw model id as returned by the provider, e.g. "llama3.2" */
  rawId: string
  /** Human-readable display label */
  label: string
  /** Provider that owns this model */
  providerId: CodevalancheDesktopModelDiscoveryProvider
  /** Always false for local discovered models */
  requiresApiKey: false
  /** Always true for local discovered models */
  isLocalOfflineCapable: true
  /** true when this is the static local-auto placeholder, not a real discovered model */
  isStaticPlaceholder: boolean
  /**
   * The window the model is LOADED at, as its server reports it: the same
   * /api/tags response from the ready managed runtime, or LM Studio's own
   * `loaded_context_length` (`/api/v0/models`).
   */
  loadedContextWindowTokens?: number
  /** LM Studio's own `max_context_length` for the model: what its weights declare, not what it is loaded at. */
  maxContextWindowTokens?: number
}

/**
 * A descriptor for a model-list HTTP request that the caller can execute.
 * This module never performs the request itself.
 */
export type CodevalancheDesktopModelDiscoveryRequest = {
  providerId: CodevalancheDesktopModelDiscoveryProvider
  /** Full URL to GET for the model list */
  url: string
  /** HTTP method (always GET for discovery) */
  method: "GET"
}

// ---------------------------------------------------------------------------
// Raw payload shapes (unvalidated inputs from provider endpoints)
// ---------------------------------------------------------------------------

// Older local engines can omit the lifecycle and the optional model metadata.
const tagList = ModelTags.partial({ lifecycle: true })
const namedModel = TagRow.pick({ name: true })

type OpenAiRawModel = {
  id?: unknown
  label?: unknown
  object?: unknown
}

type OpenAiCompatibleModelsPayload = {
  data?: unknown
}

// ---------------------------------------------------------------------------
// Request descriptor builder
// ---------------------------------------------------------------------------

/**
 * Builds a discovery request descriptor for the given provider and base URL.
 *
 * - creator-local -> GET {baseUrl}/api/tags
 * - lmstudio     -> GET {baseUrl}/models  (if baseUrl ends with /v1)
 *                   GET {baseUrl}/v1/models (otherwise)
 * - openai-compatible-local -> same /models rules as lmstudio
 *
 * Does not perform any network call.
 */
export function buildCodevalancheDesktopModelDiscoveryRequest(
  providerId: CodevalancheDesktopModelDiscoveryProvider,
  baseUrl: string,
): CodevalancheDesktopModelDiscoveryRequest {
  const trimmed = baseUrl.trim().replace(/\/+$/, "")

  let url: string

  // WIRE-DIALECT decision, read from the declaration rather than from the
  // provider-id literal: `/api/tags` is the codevalanche-native model-list route and
  // `/v1/models` the OpenAI-compatible one. A second codevalanche-native speaker
  // must be asked on its own route, not on the other dialect's.
  const dialect = readCodevalancheDesktopLocalEngineWireDialect(providerId)
  if (dialect === "codevalanche-native") {
    url = `${trimmed}/api/tags`
  } else {
    if (dialect !== null && dialect !== "openai-compatible") {
      assertCodevalancheDesktopLocalEngineWireDialectHandled(dialect, "buildCodevalancheDesktopModelDiscoveryRequest")
    }
    // lmstudio and openai-compatible-local both follow the OpenAI /models
    // convention, as does an id this build declares no dialect for — which
    // reached this same branch before the dialect was declared and still does.
    if (trimmed.endsWith("/v1")) {
      url = `${trimmed}/models`
    } else {
      url = `${trimmed}/v1/models`
    }
  }

  return { providerId, url, method: "GET" }
}

// ---------------------------------------------------------------------------
// Model id helpers
// ---------------------------------------------------------------------------

/**
 * Returns a stable namespaced model id for a local discovered model.
 * e.g. ("creator-local", "llama3.2") -> "creator-local:llama3.2"
 */
export function normalizeDiscoveredLocalModelId(
  providerId: CodevalancheDesktopModelDiscoveryProvider,
  rawModelId: string,
): string {
  const clean = rawModelId.trim()
  if (!clean) return ""
  return `${providerId}:${clean}`
}

// ---------------------------------------------------------------------------
// Response parsers
// ---------------------------------------------------------------------------

/**
 * Parses a Codevalanche Local /api/tags response payload into discovered models.
 *
 * Expected shape: { models: [{ name: string, modified_at?: string, size?: number }] }
 * Malformed entries are silently skipped.
 * Returns models sorted alphabetically by label.
 */
export function parseCodevalancheLocalTagsResponse(payload: unknown): CodevalancheDesktopDiscoveredModel[] {
  if (!isPlainObject(payload)) return []

  const raw = tagList.safeParse(payload).data?.models
  if (!raw) return []

  const models: CodevalancheDesktopDiscoveredModel[] = []

  const lifecycle = isPlainObject(payload.lifecycle) ? payload.lifecycle : null
  const loadedContext = lifecycle?.status === "ready" && lifecycle.modelReady === true
    && Number.isSafeInteger(lifecycle.contextWindowTokens) && (lifecycle.contextWindowTokens as number) > 0
    ? lifecycle.contextWindowTokens as number : null

  for (const entry of raw) {
    if (!isPlainObject(entry)) continue
    const name = namedModel.safeParse(entry).data?.name
    if (typeof name !== "string" || !name.trim()) continue

    const rawId = name.trim()
    const id = normalizeDiscoveredLocalModelId("creator-local", rawId)
    if (!id) continue

    models.push({
      id,
      rawId,
      label: formatCodevalancheLocalModelDisplayName(typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : rawId),
      providerId: "creator-local",
      requiresApiKey: false,
      isLocalOfflineCapable: true,
      isStaticPlaceholder: false,
      ...(loadedContext !== null && lifecycle?.tag === rawId ? { loadedContextWindowTokens: loadedContext } : {}),
    })
  }

  return models.sort(byLabel)
}

/**
 * Parses an OpenAI-compatible /models response payload into discovered models.
 *
 * Expected shape: { data: [{ id: string, object?: "model" }] }
 * Malformed entries are silently skipped.
 * Returns models sorted alphabetically by label.
 */
export function parseOpenAiCompatibleModelsResponse(
  payload: unknown,
  providerId: CodevalancheDesktopModelDiscoveryProvider,
): CodevalancheDesktopDiscoveredModel[] {
  if (!isPlainObject(payload)) return []

  const raw = (payload as OpenAiCompatibleModelsPayload).data
  if (!Array.isArray(raw)) return []

  const models: CodevalancheDesktopDiscoveredModel[] = []

  for (const entry of raw) {
    if (!isPlainObject(entry)) continue
    const id = (entry as OpenAiRawModel).id
    if (typeof id !== "string" || !id.trim()) continue

    const rawId = id.trim()
    const namespacedId = normalizeDiscoveredLocalModelId(providerId, rawId)
    if (!namespacedId) continue

    models.push({
      id: namespacedId,
      rawId,
      label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : rawId,
      providerId,
      requiresApiKey: false,
      isLocalOfflineCapable: true,
      isStaticPlaceholder: false,
    })
  }

  return models.sort(byLabel)
}

/**
 * LM Studio's own REST listing, beside the OpenAI-compatible one: the same
 * server, `/api/v0/models` instead of `/v1/models`. Only this listing carries
 * the server's own context numbers (`loaded_context_length`,
 * `max_context_length`); `/v1/models` names the models and nothing else.
 */
export function buildCodevalancheDesktopLmStudioNativeModelsUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/u, "").replace(/\/v1$/u, "")}/api/v0/models`
}

export type CodevalancheDesktopLmStudioModelContext = {
  /** `loaded_context_length` of a model LM Studio reports as loaded; null when it is not loaded or the server does not say. */
  readonly loadedContextWindowTokens: number | null
  readonly maxContextWindowTokens: number | null
}

/**
 * Reads LM Studio's `/api/v0/models` answer, keyed by the raw model id:
 * `{ data: [{ id, state: "loaded" | "not-loaded", max_context_length, loaded_context_length? }] }`.
 * A not-loaded model has no loaded window (LM Studio picks one when it loads
 * it); nothing is inferred from the maximum.
 */
export function parseLmStudioNativeModelsContextResponse(payload: unknown): ReadonlyMap<string, CodevalancheDesktopLmStudioModelContext> {
  const contexts = new Map<string, CodevalancheDesktopLmStudioModelContext>()
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return contexts
  for (const entry of payload.data) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim()) continue
    const loadedContextWindowTokens = entry.state === undefined || entry.state === "loaded" ? positiveInteger(entry.loaded_context_length) : null
    const maxContextWindowTokens = positiveInteger(entry.max_context_length)
    if (loadedContextWindowTokens === null && maxContextWindowTokens === null) continue
    contexts.set(entry.id.trim(), { loadedContextWindowTokens, maxContextWindowTokens })
  }
  return contexts
}

/** Attaches LM Studio's own context numbers to the LM Studio models it named. */
export function applyLmStudioNativeModelContexts(
  models: readonly CodevalancheDesktopDiscoveredModel[],
  contexts: ReadonlyMap<string, CodevalancheDesktopLmStudioModelContext>,
): CodevalancheDesktopDiscoveredModel[] {
  return models.map((model) => {
    const context = model.providerId === "lmstudio" && !model.isStaticPlaceholder ? contexts.get(model.rawId) : undefined
    if (!context) return model
    return {
      ...model,
      ...(context.loadedContextWindowTokens !== null ? { loadedContextWindowTokens: context.loadedContextWindowTokens } : {}),
      ...(context.maxContextWindowTokens !== null ? { maxContextWindowTokens: context.maxContextWindowTokens } : {}),
    }
  })
}

// ---------------------------------------------------------------------------
// Fallback and merge helpers
// ---------------------------------------------------------------------------

/**
 * Returns a static local-auto placeholder model for the given provider.
 * Used when discovery fails or returns no models.
 */
export function buildFallbackLocalAutoModel(
  providerId: CodevalancheDesktopModelDiscoveryProvider,
): CodevalancheDesktopDiscoveredModel {
  return {
    id: `${providerId}:local-auto`,
    rawId: "local-auto",
    label: `${providerLabel(providerId)} - Auto`,
    providerId,
    requiresApiKey: false,
    isLocalOfflineCapable: true,
    isStaticPlaceholder: true,
  }
}

/**
 * Merges discovered models with a local-auto placeholder, ensuring the
 * placeholder always appears first.
 *
 * - The local-auto entry is always present (position 0).
 * - Discovered models follow in sorted order.
 * - Duplicate ids are deduplicated (discovered wins over a second placeholder).
 */
export function mergeDiscoveredModelsWithLocalAuto(
  providerId: CodevalancheDesktopModelDiscoveryProvider,
  discoveredModels: CodevalancheDesktopDiscoveredModel[],
): CodevalancheDesktopDiscoveredModel[] {
  const localAuto = buildFallbackLocalAutoModel(providerId)
  const localAutoId = localAuto.id

  // Deduplicate: skip any discovered model that collides with local-auto id
  const unique = discoveredModels.filter((m) => m.id !== localAutoId)

  return [localAuto, ...unique]
}

// ---------------------------------------------------------------------------
// Private utilities
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function positiveInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
}

function byLabel(a: CodevalancheDesktopDiscoveredModel, b: CodevalancheDesktopDiscoveredModel): number {
  return a.label.localeCompare(b.label)
}

function providerLabel(providerId: CodevalancheDesktopModelDiscoveryProvider): string {
  switch (providerId) {
    case "creator-local":
      return "Codevalanche Local"
    case "lmstudio":
      return "LM Studio"
    case "openai-compatible-local":
      return "Local OpenAI-Compatible"
  }
}
