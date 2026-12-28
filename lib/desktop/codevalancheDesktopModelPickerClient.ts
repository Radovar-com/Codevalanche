import { CatalogRow } from "../generated/contracts/model-picker-display.ts"
import { isRecord } from "../isRecord.ts"
import { CODEVALANCHE_ROUTE_NO_LIMIT } from "../client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheDesktopFetchLike } from "./local-models/codevalancheDesktopLocalModelDiscoveryClient.ts"
import type {
  CodevalancheChatModelsResponse,
  CodevalancheChatModelsStatus,
  CodevalancheChatModelsFallbackReason,
  CodevalancheProviderCatalogState,
} from "../../app/studio/_components/CodevalancheStudioModelPicker.tsx"
import {
  beginCodevalancheDesktopModelsAuthorityRead,
  publishCodevalancheDesktopModelsAuthorityRead,
  readCodevalancheDesktopModelsAuthoritySnapshot,
  readCodevalancheDesktopModelsAuthorityProfileScope,
} from "./codevalancheDesktopModelsAuthoritySnapshot.ts"
import { STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS } from "./codevalancheDesktopModelDiscoveryRevalidation.ts"
import {
  mapCodevalancheDesktopModelsToUiOptions,
} from "./codevalancheDesktopModelPickerMapping.ts"
import type { CodevalancheDesktopModelApiResponse } from "./codevalancheDesktopModelPickerMapping.ts"
import { readCodevalancheConfiguredConnectionInventory } from "../ai/codevalancheConfiguredConnections.ts"
import {
  CODEVALANCHE_DESKTOP_MODELS_SELECTED_QUERY,
  normalizeCodevalancheDesktopModelsSelectedModelId,
} from "./codevalancheDesktopModelsAnswerSelection.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

function normalizeCodevalancheChatModelsFallbackReason(
  reason: string | null | undefined,
): CodevalancheChatModelsFallbackReason {
  switch (reason) {
    case "missing_api_key":
    case "empty_live_discovery":
    case "live_discovery_failed":
    case "settings_authority_unavailable":
      return reason
    default:
      return null
  }
}

/**
 * The per-provider catalog states, validated on the way in.
 *
 * 4B.1 published them and this client dropped them on the floor (review
 * finding, 2026-09-12). They are read defensively rather than trusted: an
 * invented state word would reach the picker as a row it cannot label, and an
 * older host sends nothing at all, which must stay a silent absence rather than
 * an empty list that reads as "no provider has a catalog".
 */
const providerDisplay = CatalogRow.pick({ providerId: true, state: true, error: true, modelCount: true })

function readCodevalancheDesktopProviderCatalogs(
  value: unknown,
): readonly CodevalancheProviderCatalogState[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return []
    const record = entry as Record<string, unknown>
    // Older hosts omit counts or errors. Keep the existing display defaults.
    const parsed = providerDisplay.safeParse({
      providerId: record.providerId,
      state: record.state,
      error: typeof record.error === "string" ? record.error : null,
      modelCount: typeof record.modelCount === "number" && Number.isFinite(record.modelCount)
        ? Math.max(0, Math.trunc(record.modelCount))
        : 0,
    })
    return parsed.success && parsed.data.providerId.length > 0 ? [parsed.data] : []
  })
}

function readCodevalancheDesktopResponseStatus(response: { ok: boolean }): number | "unknown" {
  return "status" in response && typeof response.status === "number"
    ? response.status
    : "unknown"
}

export type CodevalancheDesktopModelsReadOptions = {
  /** Private reader provenance, invoked before shared publication; never sent over HTTP. */
  readonly onAuthorityResult?: (readSeq: number) => void
  /** Current configured state over the same cached feed; does not start a provider sweep when one is known. */
  readonly connectionsOnly?: boolean
  readonly fresh?: boolean
  readonly signal?: AbortSignal
  /** The current consumer, including the last asker of a coalesced read. */
  readonly isCancelled?: () => boolean
  readonly deadlineMs?: number
  /**
   * #34: the concrete model the composer holds. The route starts its discovery
   * at once, rather than after the boot, when the answer it serves lacks it.
   * Not sent with `fresh`, which computes inline anyway.
   */
  readonly selectedModelId?: string | null
}

function buildCodevalancheDesktopModelsUrl(options?: CodevalancheDesktopModelsReadOptions): string {
  if (options?.fresh === true) return `${codevalancheRoutePath("/api/codevalanche-desktop/models")}?fresh=1`
  if (options?.connectionsOnly === true) return `${codevalancheRoutePath("/api/codevalanche-desktop/models")}?view=connections`
  const selected = normalizeCodevalancheDesktopModelsSelectedModelId(options?.selectedModelId)
  return selected
    ? `${codevalancheRoutePath("/api/codevalanche-desktop/models")}?${CODEVALANCHE_DESKTOP_MODELS_SELECTED_QUERY}=${encodeURIComponent(selected)}`
    : codevalancheRoutePath("/api/codevalanche-desktop/models")
}

export type CodevalancheDesktopModelClientResult = {
  status: CodevalancheChatModelsStatus
  response: CodevalancheChatModelsResponse
  error: string | null
  readonly cancelled?: true
}

// A cold read may include native CLI qualification and the host's 120 s
// model-start budget. Settings and composer share this whole-read ceiling.
export const CODEVALANCHE_DESKTOP_MODELS_READ_DEADLINE_MS = 120_000

function interruptedModelsRead(cancelled: boolean): CodevalancheDesktopModelClientResult {
  return { status: "fallback", error: cancelled ? "models_read_cancelled" : "models_read_timeout",
    ...(cancelled ? { cancelled: true as const } : {}),
    response: { source: "fallback", degraded: true, fallbackReason: "live_discovery_failed",
      defaultModelId: "", models: [], selectedModelChoice: null, connections: [] } }
}

/**
 * One request for readers that ask at the same time (Ș3, 28 Nov 2026).
 *
 * The composer, Settings, the project's agent defaults, the automations dialog
 * and onboarding read the model list each on its own, several with a poll of
 * their own; one GET /models was measured at +630 MB in the engine. A reader
 * that asks while the same address is already on its way waits for that
 * answer instead of sending another. Each reader keeps its own stop and its
 * own time limit; the request stops only when every reader has left.
 *
 * Never for `fresh`: a fresh read follows a change (a saved key, a sign-in),
 * and a request that left before the change cannot answer it.
 */
type SharedModelsRead = { promise: Promise<CodevalancheDesktopModelClientResult>; controller: AbortController; readers: number }
const sharedModelsReads = new WeakMap<CodevalancheDesktopFetchLike, Map<string, SharedModelsRead>>()

function sharedDesktopModelsRead(fetchImpl: CodevalancheDesktopFetchLike, options: CodevalancheDesktopModelsReadOptions | undefined, signal: AbortSignal): Promise<CodevalancheDesktopModelClientResult> {
  if (options?.fresh === true) return readCodevalancheDesktopModels(fetchImpl, options, signal)
  const url = buildCodevalancheDesktopModelsUrl(options)
  let byUrl = sharedModelsReads.get(fetchImpl)
  if (!byUrl) { byUrl = new Map(); sharedModelsReads.set(fetchImpl, byUrl) }
  const reads = byUrl
  let read = reads.get(url)
  if (!read) {
    const controller = new AbortController()
    const entry: SharedModelsRead = { controller, readers: 0, promise: readCodevalancheDesktopModels(fetchImpl, options, controller.signal) }
    void entry.promise.finally(() => { if (reads.get(url) === entry) reads.delete(url) })
    reads.set(url, entry)
    read = entry
  }
  const shared = read
  shared.readers += 1
  const leave = () => {
    shared.readers -= 1
    if (shared.readers > 0) return
    if (reads.get(url) === shared) reads.delete(url)
    shared.controller.abort()
  }
  signal.addEventListener("abort", leave, { once: true })
  return shared.promise.then(result => ({ ...result }), error => { throw error })
    .finally(() => signal.removeEventListener("abort", leave))
}

async function readBoundedDesktopModels(fetchImpl: CodevalancheDesktopFetchLike, options?: CodevalancheDesktopModelsReadOptions) {
  const controller = new AbortController()
  let stop!: (result: CodevalancheDesktopModelClientResult) => void
  const interrupted = new Promise<CodevalancheDesktopModelClientResult>(resolve => { stop = resolve })
  const cancel = () => { stop(interruptedModelsRead(true)); controller.abort() }
  const deadlineMs = Number.isSafeInteger(options?.deadlineMs) && (options?.deadlineMs ?? 0) > 0
    ? options!.deadlineMs! : CODEVALANCHE_DESKTOP_MODELS_READ_DEADLINE_MS
  const timer = setTimeout(() => { stop(interruptedModelsRead(false)); controller.abort() }, deadlineMs)
  options?.signal?.addEventListener("abort", cancel, { once: true })
  try {
    if (options?.signal?.aborted || options?.isCancelled?.()) cancel()
    return await Promise.race([interrupted,
      ...(controller.signal.aborted ? [] : [sharedDesktopModelsRead(fetchImpl, options, controller.signal)])])
  } finally {
    clearTimeout(timer)
    options?.signal?.removeEventListener("abort", cancel)
  }
}

/**
 * Client-side helper to fetch and parse models for the Codevalanche Desktop AI picker.
 * Never throws, safely degrades to the web fallback options if the API is unreachable
 * or returns malformed data.
 *
 * It uses the injected `fetchImpl` to avoid direct `window.fetch` dependencies in tests.
 *
 * EVERY ANSWER IS ALSO LEFT WHERE OTHER SURFACES CAN SEE IT (lot D9). This is
 * the one reader of the models authority on the client; Settings used to have
 * no view of it at all, so a provider whose catalog had failed still read
 * "Connected" on its card while the picker had nothing to offer. The ticket is
 * taken BEFORE the request so two overlapping reads are ordered by when they
 * were asked, never by which one came back last. Publishing is a side effect on
 * a module-scope snapshot only: the result returned here is unchanged.
 */
export async function fetchCodevalancheDesktopModels(
  fetchImpl: CodevalancheDesktopFetchLike,
  options?: CodevalancheDesktopModelsReadOptions,
): Promise<CodevalancheDesktopModelClientResult> {
  const readSeq = beginCodevalancheDesktopModelsAuthorityRead()
  const result = await readBoundedDesktopModels(fetchImpl, options)
  if (result.cancelled || options?.signal?.aborted || options?.isCancelled?.()) return result
  try { options?.onAuthorityResult?.(readSeq) } catch { /* A presentation observer cannot change the authority answer. */ }
  publishCodevalancheDesktopModelsAuthorityRead({
    readSeq,
    answer: {
      models: result.response.models,
      catalogModels: result.response.catalogModels,
      providerCatalogs: result.response.providerCatalogs ?? null,
    },
    generation: result.response.catalogGeneration ?? null,
    fallbackReason: result.response.fallbackReason,
    // `error` is set only when the authority never spoke - a non-ok status, a
    // thrown fetch, a body this client could not parse. An authoritative empty
    // list is an ANSWER and must not be recorded as a failure.
    answerError: result.error,
    presentation: result.response,
  })
  return result
}

const COLD_MODELS_READ_KEY = Symbol.for("codevalanche.models-authority.cold-read.v1")
const coldReadGlobals = globalThis as typeof globalThis & { [key: symbol]: { pending: Promise<void> | null; profileScope?: string | null } | undefined }
const coldAuthorityState = coldReadGlobals[COLD_MODELS_READ_KEY] ??= { pending: null }
/**
 * A Settings-only reader must finish the authority's explicitly pending answer.
 * One session read uses the same publisher and budget as the composer, with no
 * second catalog/cache and no selection or provider-auth mutations.
 */
export function completeCodevalancheDesktopModelsColdRead(fetchImpl: CodevalancheDesktopFetchLike): Promise<void> {
  const profileScope = readCodevalancheDesktopModelsAuthorityProfileScope()
  if (coldAuthorityState.pending && (coldAuthorityState.profileScope ?? null) === profileScope) return coldAuthorityState.pending
  const cancelled = () => readCodevalancheDesktopModelsAuthorityProfileScope() !== profileScope
  const unsettled = () => {
    const snapshot = readCodevalancheDesktopModelsAuthoritySnapshot()
    return !cancelled() && snapshot !== null && snapshot.answerError === null && snapshot.presentation !== undefined
      && (snapshot.presentation.revalidating === true || snapshot.presentation.providerCatalogs?.some(entry => entry.state === "loading") === true)
  }
  const operation = (async () => {
    if (readCodevalancheDesktopModelsAuthoritySnapshot() === null) await fetchCodevalancheDesktopModels(fetchImpl, { isCancelled: cancelled })
    for (let poll = 0; poll < STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS && unsettled(); poll++) {
      await new Promise<void>(resolve => setTimeout(resolve, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS))
      // Another reader may have completed discovery while this one waited.
      if (!unsettled()) return
      await fetchCodevalancheDesktopModels(fetchImpl, { isCancelled: cancelled })
    }
  })().finally(() => { if (coldAuthorityState.pending === operation) coldAuthorityState.pending = null })
  coldAuthorityState.pending = operation
  coldAuthorityState.profileScope = profileScope
  return operation
}

const isModelRow = (row: unknown) => isRecord(row) && typeof row.id === "string" && typeof row.label === "string"

/**
 * What the picker cannot do without; its other members are each checked where they are read.
 * A model without a readable id and name is left out alone; an answer with none left is refused.
 */
function readModelsAnswer(value: unknown): CodevalancheDesktopModelApiResponse | null {
  if (!isRecord(value) || !Array.isArray(value.models)) return null
  const models = value.models.filter(isModelRow)
  if (value.models.length && !models.length) return null
  const lists = Object.fromEntries((["catalogModels", "storedOnlyModels"] as const).flatMap(name => {
    const rows = value[name]
    return Array.isArray(rows) ? [[name, rows.filter(isModelRow)]] : []
  }))
  return { ...value, ...lists, models } as CodevalancheDesktopModelApiResponse
}

async function readCodevalancheDesktopModels(
  fetchImpl: CodevalancheDesktopFetchLike,
  options?: CodevalancheDesktopModelsReadOptions,
  signal?: AbortSignal,
): Promise<CodevalancheDesktopModelClientResult> {
  const fallbackResult: CodevalancheDesktopModelClientResult = {
    status: "fallback",
    error: "live_discovery_failed",
    response: {
      source: "fallback",
      degraded: true,
      fallbackReason: "live_discovery_failed",
      defaultModelId: "",
      models: [],
      selectedModelChoice: null,
      connections: [],
    },
  }

  try {
    // Provider readiness can change while Codevalanche is open (for example, after
    // a subscription verification). Never let the browser reuse the model list
    // captured before that transition. `fresh=1` additionally tells the server
    // to skip its own short probe cache - Settings changes send it so a
    // just-connected provider shows up immediately.
    const requestInit = {
      method: "GET",
      cache: "no-store" as const,
      priority: "high" as const,
      signal,
      // The whole read has its own deadline (CODEVALANCHE_DESKTOP_MODELS_READ_DEADLINE_MS, or the
      // caller's deadlineMs) on `signal`; the route client's shorter default must not cut it first.
      ...CODEVALANCHE_ROUTE_NO_LIMIT,
    }
    const res = await fetchImpl(buildCodevalancheDesktopModelsUrl(options), requestInit)
    if (!res.ok) {
      return {
        ...fallbackResult,
        error: `Non-ok response: ${readCodevalancheDesktopResponseStatus(res)}`,
      }
    }

    const payload = readModelsAnswer(await res.json())
    if (!payload) {
      return {
        ...fallbackResult,
        error: "Malformed JSON response from desktop API",
      }
    }

    const mapped = mapCodevalancheDesktopModelsToUiOptions(payload, null)

    return {
      status: mapped.source === "fallback" || mapped.models.length === 0
        ? "fallback"
        : mapped.degraded
          ? "mixed"
          : "live",
      error: null,
      response: {
        source: mapped.source,
        degraded: mapped.degraded,
        fallbackReason: normalizeCodevalancheChatModelsFallbackReason(mapped.fallbackReason),
        defaultModelId: mapped.defaultModelId,
        models: mapped.models,
        ...(Array.isArray(mapped.catalogModels) ? { catalogModels: mapped.catalogModels } : {}),
        ...(Array.isArray(mapped.storedOnlyModels) && mapped.storedOnlyModels.length > 0
          ? { storedOnlyModels: mapped.storedOnlyModels }
          : {}),
        selectedModelChoice: mapped.selectedModelChoice ?? null,
        connections: mapped.connections ?? [],
        ...(() => {
          if (payload.configuredConnectionInventory === undefined) return payload.configuredConnectionInventoryError === "invalid_snapshot"
            ? { configuredConnectionInventoryError: "invalid_snapshot" as const } : {}
          const inventory = readCodevalancheConfiguredConnectionInventory(payload.configuredConnectionInventory)
          return inventory ? { configuredConnectionInventory: inventory }
            : { configuredConnectionInventoryError: "invalid_snapshot" as const }
        })(),
        revalidating: payload.revalidating === true,
        // P5: the world token, forwarded verbatim when the host sends a string
        // and omitted otherwise, so an older host stays silent rather than
        // claiming a generation of its own.
        ...(typeof payload.catalogGeneration === "string"
          ? { catalogGeneration: payload.catalogGeneration }
          : {}),
        // Kept, at last: the per-provider verdicts the host has published since
        // 4B.1 and nothing read. `undefined` when the host sent none, so an older
        // host stays silent instead of claiming every provider has no catalog.
        ...(() => {
          const providerCatalogs = readCodevalancheDesktopProviderCatalogs(
            "providerCatalogs" in payload ? payload.providerCatalogs : undefined,
          )
          return providerCatalogs ? { providerCatalogs } : {}
        })(),
      },
    }
  } catch (err: unknown) {
    return {
      ...fallbackResult,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
