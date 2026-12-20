/**
 * codevalancheDesktopLocalModelDiscoveryClient.ts
 *
 * Injected HTTP client for Codevalanche Desktop local AI model discovery.
 *
 * Rules:
 * - Never uses global fetch directly. Always uses the injected fetchImpl.
 * - Never throws for provider/network failures; errors are returned in-band.
 * - Delegates URL building to buildCodevalancheDesktopModelDiscoveryRequest.
 * - Delegates parsing to parseCodevalancheLocalTagsResponse / parseOpenAiCompatibleModelsResponse.
 * - Always merges result with local-auto via mergeDiscoveredModelsWithLocalAuto.
 */

import {
  applyLmStudioNativeModelContexts,
  buildCodevalancheDesktopLmStudioNativeModelsUrl,
  buildCodevalancheDesktopModelDiscoveryRequest,
  buildFallbackLocalAutoModel,
  mergeDiscoveredModelsWithLocalAuto,
  parseCodevalancheLocalTagsResponse,
  parseLmStudioNativeModelsContextResponse,
  parseOpenAiCompatibleModelsResponse,
} from "./codevalancheDesktopLocalModelDiscovery.ts"

import { resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl } from "./codevalancheDesktopManagedLocalEngineTrust.ts"

import {
  assertCodevalancheDesktopLocalEngineWireDialectHandled,
  readCodevalancheDesktopLocalEngineWireDialect,
} from "./codevalancheDesktopLocalEngineWireDialect.ts"

import type {
  CodevalancheDesktopDiscoveredModel,
  CodevalancheDesktopLmStudioModelContext,
  CodevalancheDesktopModelDiscoveryProvider,
  CodevalancheDesktopModelDiscoveryRequest,
} from "./codevalancheDesktopLocalModelDiscovery.ts"

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Minimal fetch-compatible function signature.
 * Callers inject a real fetch or a test double.
 *
 * `redirect` is declared because every request built on this seam goes to a
 * base URL the USER configured, which is untrusted input. Leaving the field off
 * the type made the chat side's `redirect: "error"` only structurally tolerated
 * and left the discovery GET silently on fetch's `"follow"` default — an
 * endpoint could 302 Codevalanche's `/v1/models` probe to an arbitrary host and
 * populate the model picker from the response. Declaring it here makes every
 * call site's containment visible to the type checker.
 */
export type CodevalancheDesktopFetchLike = (
  url: string,
  init?: {
    method?: string
    cache?: RequestCache
    priority?: "high" | "low" | "auto"
    redirect?: RequestRedirect
    signal?: AbortSignal
    headers?: Record<string, string>
    body?: string
  },
) => Promise<{
  ok: boolean
  status?: number
  body?: ReadableStream<Uint8Array> | null
  json(): Promise<unknown>
}>

/** Input for a single local model discovery call. */
export type CodevalancheDesktopDiscoveryClientInput = {
  /** Local provider to discover models from */
  providerId: CodevalancheDesktopModelDiscoveryProvider
  /** Base URL of the provider (e.g. "http://127.0.0.1:11434") */
  baseUrl: string
  /** Injected fetch implementation. Never uses global fetch. */
  fetchImpl: CodevalancheDesktopFetchLike
  /**
   * Optional timeout in milliseconds.
   * When provided an AbortController signal is wired up.
   * Defaults to no timeout.
   */
  timeoutMs?: number
  /**
   * LM Studio only: after its model list answers, also read LM Studio's own
   * `/api/v0/models` for the window each loaded model runs at. Opt-in, so a
   * caller that wants exactly the one model-list request keeps it.
   */
  readLmStudioNativeContexts?: boolean
}

/** Result of a single local model discovery call. */
export type CodevalancheDesktopDiscoveryClientResult = {
  /** true when the HTTP call succeeded and models were parsed */
  ok: boolean
  providerId: CodevalancheDesktopModelDiscoveryProvider
  /** The request descriptor that was used */
  request: CodevalancheDesktopModelDiscoveryRequest
  /**
   * Discovered models merged with local-auto placeholder.
   * local-auto is always at index 0.
   * Never empty.
   */
  models: CodevalancheDesktopDiscoveredModel[]
  /** Human-readable error message, or null on success */
  error: string | null
  /**
   * true when the result is a fallback due to network/parse failure.
   * false when models were successfully discovered.
   */
  degraded: boolean
}

// ---------------------------------------------------------------------------
// Main client function
// ---------------------------------------------------------------------------

/**
 * Discovers local AI models for the given provider using an injected fetch.
 *
 * Never throws. All errors are captured and returned in the result.
 * The result always includes at least the local-auto placeholder model.
 */
export async function discoverCodevalancheDesktopLocalModels(
  input: CodevalancheDesktopDiscoveryClientInput,
): Promise<CodevalancheDesktopDiscoveryClientResult> {
  const { providerId, baseUrl, fetchImpl, timeoutMs } = input
  const request = buildCodevalancheDesktopModelDiscoveryRequest(providerId, baseUrl)

  // Wire timeout if requested
  let controller: AbortController | null = null
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  let signal: AbortSignal | undefined

  if (timeoutMs !== undefined && timeoutMs > 0) {
    controller = new AbortController()
    signal = controller.signal
    timeoutHandle = setTimeout(() => controller!.abort(), timeoutMs)
  }

  const fallback = buildDegradedResult(providerId, request)
  // LM Studio's own listing, read beside its model list rather than after it,
  // so the probe costs the slower of the two answers, never their sum.
  const lmStudioContexts = providerId === "lmstudio" && input.readLmStudioNativeContexts === true ? new AbortController() : null

  try {
    // Discovery may point anywhere the user configured; the engine token is
    // attached only when the endpoint is this Codevalanche's own managed engine.
    // A null result means it IS ours and the lock is unreadable, so the request
    // is abandoned rather than sent unauthenticated.
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl(baseUrl)
    if (!auth) return { ...fallback, error: "Codevalanche Local AI Engine is not running." }
    // redirect: "error" — the base URL is user-configured and therefore
    // untrusted. A redirect is rejected rather than followed, so the models
    // that populate the picker can only ever come from the host the user
    // actually pointed at. A rejected redirect throws and lands in the catch
    // below, which degrades to the local-auto placeholder and invents nothing.
    //
    // The two guards compose, and the combination is stronger than either: once
    // a credential can ride on this request, following a redirect chosen by a
    // user-configured host would be a way to hand it somewhere we never meant
    // to reach.
    const listing = fetchImpl(request.url, { method: "GET", headers: auth, redirect: "error", signal })
    const nativeContexts = lmStudioContexts ? readLmStudioNativeContexts({ baseUrl, fetchImpl, headers: auth, controller: lmStudioContexts }) : null
    const response = await listing

    if (!response.ok) {
      return {
        ...fallback,
        error: `Discovery endpoint returned non-ok status ${response.status}`,
      }
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      return {
        ...fallback,
        error: "Failed to parse discovery response as JSON",
      }
    }

    // WIRE-DIALECT decision, read from the declaration rather than from the
    // provider-id literal: `{ models: [{ name }] }` is the codevalanche-native
    // model-list body, `{ data: [{ id }] }` the OpenAI-compatible one. This is
    // the parser half of the route decision made in
    // `buildCodevalancheDesktopModelDiscoveryRequest`; the two must not drift.
    const discoveryDialect = readCodevalancheDesktopLocalEngineWireDialect(providerId)
    let discovered: CodevalancheDesktopDiscoveredModel[]
    if (discoveryDialect === "codevalanche-native") {
      discovered = parseCodevalancheLocalTagsResponse(payload)
    } else {
      if (discoveryDialect !== null && discoveryDialect !== "openai-compatible") {
        assertCodevalancheDesktopLocalEngineWireDialectHandled(discoveryDialect, "executeCodevalancheDesktopLocalModelDiscovery response parse")
      }
      discovered = parseOpenAiCompatibleModelsResponse(payload, providerId)
    }
    if (nativeContexts) {
      const contexts = await nativeContexts
      if (contexts) discovered = applyLmStudioNativeModelContexts(discovered, contexts)
      recordLmStudioLoadedContexts(discovered)
    }

    const models = mergeDiscoveredModelsWithLocalAuto(providerId, discovered)

    return {
      ok: true,
      providerId,
      request,
      models,
      error: null,
      degraded: false,
    }
  } catch (err: unknown) {
    // Defect 4 (3 Dec 2026): "timed out" only when this call's own deadline
    // fired or the fetch says AbortError, never because a peer's sentence says
    // "connection aborted".
    const isAbort = controller?.signal.aborted === true
      || (err instanceof Error && err.name === "AbortError")

    return {
      ...fallback,
      error: isAbort
        ? `Discovery timed out after ${timeoutMs ?? 0}ms`
        : `Discovery fetch failed: ${err instanceof Error ? err.message : String(err)}${describeDiscoveryFetchCause(err)}`,
    }
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle)
    lmStudioContexts?.abort()
  }
}

// ---------------------------------------------------------------------------
// LM Studio's own context numbers
// ---------------------------------------------------------------------------

/** Bounded on its own: a slow second listing must not hold the model list. */
const LM_STUDIO_NATIVE_CONTEXT_TIMEOUT_MS = 1_000

/**
 * The windows LM Studio last reported its loaded models running at, keyed by
 * the qualified id (`lmstudio:<id>`). One cell per process (Next can load this
 * module once per route chunk), replaced whole by every observation, so a
 * model LM Studio has since unloaded stops being read.
 */
const LM_STUDIO_LOADED_CONTEXTS = Symbol.for("codevalanche.desktop.lmstudio.loaded_model_contexts.v1")
function lmStudioLoadedContexts(): Map<string, number> {
  const holder = globalThis as typeof globalThis & { [LM_STUDIO_LOADED_CONTEXTS]?: Map<string, number> }
  return holder[LM_STUDIO_LOADED_CONTEXTS] ??= new Map()
}

/** LM Studio's own `loaded_context_length` for a model it last reported loaded, or null. */
export function readCodevalancheDesktopLmStudioLoadedContextWindow(selectedModelId: string): number | null {
  return lmStudioLoadedContexts().get((selectedModelId || "").trim()) ?? null
}

function recordLmStudioLoadedContexts(models: readonly CodevalancheDesktopDiscoveredModel[]): void {
  const cell = lmStudioLoadedContexts()
  cell.clear()
  for (const model of models) {
    if (typeof model.loadedContextWindowTokens === "number") cell.set(model.id, model.loadedContextWindowTokens)
  }
}

/**
 * LM Studio's `/api/v0/models`, contained like the model list (redirect
 * refused, same headers). Never rejects: an LM Studio without the listing, one
 * too slow to answer it, or a probe that ended first yields null, and then the
 * model list stands and no window is claimed.
 */
function readLmStudioNativeContexts(input: {
  readonly baseUrl: string
  readonly fetchImpl: CodevalancheDesktopFetchLike
  readonly headers: Record<string, string>
  readonly controller: AbortController
}): Promise<ReadonlyMap<string, CodevalancheDesktopLmStudioModelContext> | null> {
  return new Promise((resolve) => {
    const { signal } = input.controller
    let done = false
    const finish = (value: ReadonlyMap<string, CodevalancheDesktopLmStudioModelContext> | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const onAbort = () => finish(null)
    const timer = setTimeout(() => { finish(null); input.controller.abort() }, LM_STUDIO_NATIVE_CONTEXT_TIMEOUT_MS)
    signal.addEventListener("abort", onAbort, { once: true })
    input.fetchImpl(buildCodevalancheDesktopLmStudioNativeModelsUrl(input.baseUrl), { method: "GET", headers: input.headers, redirect: "error", signal })
      .then(async (response) => response.ok ? parseLmStudioNativeModelsContextResponse(await response.json()) : null)
      .then(finish, () => finish(null))
  })
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function buildDegradedResult(
  providerId: CodevalancheDesktopModelDiscoveryProvider,
  request: CodevalancheDesktopModelDiscoveryRequest,
): CodevalancheDesktopDiscoveryClientResult {
  return {
    ok: false,
    providerId,
    request,
    models: [buildFallbackLocalAutoModel(providerId)],
    error: null,
    degraded: true,
  }
}

/**
 * The errno behind Node's opaque "fetch failed" (`ECONNREFUSED`, `ECONNRESET`,
 * ...), which lives on `cause.code`. Without it a closed port and a policy
 * refusal read the same in the sidecar log. A code only, never the message:
 * the cause's text can carry an address.
 */
function describeDiscoveryFetchCause(error: unknown): string {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  const code = cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined
  return typeof code === "string" && /^[A-Z0-9_]{3,40}$/.test(code) ? ` (${code})` : ""
}
