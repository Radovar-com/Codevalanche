import { summarizeProviderErrorBody } from "../../observability/secretValueRedaction.ts"
import { assertCodevalancheConnectionRunCredentialsCurrent, readCodevalancheConnectionRunCredential } from "../../desktop/codevalancheConnectionsRunCredentials.ts"
import { runTextModelWithConnectionCredentials } from "./connectionHttpCredentials.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModels.ts"
import { isAbortError, throwIfAborted, withAbortSignal } from "../abort.ts"
import type { CodevalancheProviderUsageParseResult } from "../codevalancheProviderCapabilityKernel.ts"
import { parseCodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityRegistry.ts"
import { classifyCodevalancheModelSelection } from "../codevalancheProviderContracts.ts"
import type { TextModelCacheAccountingSemantics } from "../textModelCacheAccounting.ts"
import { TextModelPartialOutputError } from "../textModelPartialOutputError.ts"
import {
  readTextModelProviderJsonResponse,
  requireTextModelProviderResponseText,
} from "../textModelProviderError.ts"
import type { SupportedAiProvider } from "../textModelProviderIds.ts"
import {
  buildTextModelUsage,
  normalizeTokenCount,
} from "../textModelUsage.ts"
import {
  isTextModelTextPrompt,
  serializeTextModelPromptForProvider,
} from "../textModelMessages.ts"
import {
  createCodevalancheOutboundFetch,
  type CodevalancheOutboundFetchInit,
} from "../../runtime/codevalancheOutboundHttpClient.ts"
import { readSseStream } from "./sseStream.ts"

export const ANTHROPIC_MESSAGES_API_URL = "https://api.anthropic.com/v1/messages"
export const ANTHROPIC_MODELS_API_URL = "https://api.anthropic.com/v1/models"
const ANTHROPIC_API_VERSION = "2023-06-01"

const anthropicOutboundFetch = createCodevalancheOutboundFetch("remote_api")

export type AnthropicRuntimeDependencies = {
  readonly outboundFetch?: (
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ) => Promise<Response>
}

/**
 * How the credential is presented to the endpoint. Anthropic's own API uses the
 * `x-api-key` header; Anthropic-shape third parties (e.g. Z.ai's
 * `/api/anthropic`) use `Authorization: Bearer`. This is the ONLY axis that
 * differs between such providers — the request body and response parsing are
 * identical, which is why they share this runtime instead of duplicating it.
 */
export type AnthropicAuthStyle = "x-api-key" | "bearer"

/**
 * The per-provider transport: where to POST, which credential, and how to
 * present it. Everything else (body, defaults, response/usage parsing) is shared.
 */
export interface AnthropicTransportConfig {
  baseUrl: string
  apiKey: string
  authStyle?: AnthropicAuthStyle
  /**
   * Which provider id to attribute usage (and therefore cost) to. Defaults to
   * "anthropic" so the historical Anthropic transport is byte-identical. Z.ai's
   * transport passes its own provider id so buildTextModelUsage computes cost
   * against the right pricing row at creation time (cost is fixed at creation,
   * so this must be correct by construction, not patched after).
   *
   * NOTE: the union does not yet include "zai"/"zai-plan" (added in SLICE 3).
   * Until then the Z.ai runtime passes the value through a loose type so this
   * slice compiles; SLICE 3 widens the union and the cast is removed.
   */
  usageProvider?: SupportedAiProvider
  /** Qualified accounting identity when the provider wire id is unqualified. */
  usageModelId?: string
  /**
   * The capability kernel's usage door, supplied by transports whose family
   * has migrated onto the provider capability SPI (Z.ai passes
   * `parseCodevalancheProviderReportedUsage("zai", ...)` here; the canonical
   * Anthropic transport passes the `anthropic` family's door). When present,
   * the buffered path's token counts come from this parser under the kernel's
   * fail-closed reading — absent counts stay UNKNOWN (null), never zero —
   * instead of from the inline field reads below. The second argument is the
   * invocation's model id, forwarded so the parse input can carry the real
   * model; a closure that already captured its own model id may ignore it.
   */
  readReportedUsage?: (payload: unknown, modelId: string) => CodevalancheProviderUsageParseResult
  /**
   * Cache-accounting semantics for THIS transport, DECLARED by the caller with
   * vendor evidence — never inferred from a payload.
   *
   * Omitted means `inclusive`, the non-inflating reading, per the arbitration in
   * `textModelCacheAccounting.ts`: exclusive summation is ratified only by a
   * vendor statement (Anthropic's Messages API has one; a third party that
   * merely mimics the wire shape does not inherit it). Inferring `exclusive`
   * from the mere PRESENCE of cache buckets would add cached tokens to an input
   * counter that may already contain them — double-counting every cached turn
   * into the usage ledger — and, because `exclusive` makes
   * `inputTokens` the sum of its own parts, the subset invariant could never
   * fire to surface the mistake. Under-reporting is the conservative error and
   * the invariant still throws if an inclusive assumption is wrong.
   */
  cacheAccounting?: TextModelCacheAccountingSemantics
  /**
   * Explicit protocol attestation. Anthropic enables this in its canonical
   * transport; Anthropic-shaped third parties stay buffered until fixture
   * evidence proves that their event stream is compatible.
   */
  supportsStreaming?: boolean
  /** Provider-native defaults for Anthropic-compatible transports. */
  requestDefaults?: Readonly<{
    maxOutputTokens?: number
    temperature?: number | null
    omitSamplingParameters?: boolean
  }>
  /** Server-owned provider capability lookup; never derived from request input. */
  resolveNativeMaxOutputTokens?: (modelId: string, signal?: AbortSignal) => Promise<number>
}

// Only completed capability reads are shared. An in-flight request belongs to
// its caller's cancellation signal and must not cancel another conversation.
const anthropicNativeMaxTokensCache = new Map<string, number>()

/**
 * The default transport reproduces the historical Anthropic behavior exactly:
 * the real Messages URL, the key from `ANTHROPIC_API_KEY`, and the `x-api-key`
 * header. Resolved lazily so callers that pass their own transport (Z.ai) never
 * require `ANTHROPIC_API_KEY` to be set.
 */
export function resolveDefaultAnthropicTransport(
  dependencies: AnthropicRuntimeDependencies = {},
): AnthropicTransportConfig {
  const apiKey = readCodevalancheConnectionRunCredential("anthropic")
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is missing.")
  }
  const outboundFetch = dependencies.outboundFetch ?? anthropicOutboundFetch
  return {
    baseUrl: ANTHROPIC_MESSAGES_API_URL,
    apiKey,
    authStyle: "x-api-key",
    supportsStreaming: true,
    // The `anthropic` family is migrated onto the provider capability SPI:
    // the buffered path's token counts come from the kernel's usage door, so
    // the documented cache buckets are surfaced instead of dropped and an
    // absent count stays UNKNOWN (null), never zero.
    readReportedUsage: (payload, modelId) =>
      parseCodevalancheProviderReportedUsage("anthropic", { modelId, payload }),
    // DECLARED exclusive, with vendor evidence — never inferred from the
    // payload. Anthropic's Messages API documentation states verbatim:
    // "Total input tokens in a request is the summation of `input_tokens`,
    // `cache_creation_input_tokens`, and `cache_read_input_tokens`."
    // That statement is what entitles THIS transport — and only this one — to
    // exclusive summation; an Anthropic-SHAPED third party does not inherit it
    // (Z.ai's published counter is inclusive, and declaring it exclusive
    // measured 2x input and 2x cost on a full-cache-hit turn). The statement
    // ratifies the SUM, not "absent bucket = 0": a payload missing a bucket
    // leaves the input total unknown (see textModelCacheAccounting.ts).
    cacheAccounting: "exclusive",
    resolveNativeMaxOutputTokens: (modelId, signal) => resolveAnthropicModelMaxTokens(modelId, apiKey, outboundFetch, signal),
  }
}

export function buildAnthropicRequestHeaders(
  apiKey: string,
  authStyle: AnthropicAuthStyle = "x-api-key",
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(authStyle === "bearer"
      ? { Authorization: `Bearer ${apiKey}` }
      : { "x-api-key": apiKey }),
    "anthropic-version": ANTHROPIC_API_VERSION,
  }
}

/**
 * Single source of truth for the Messages API request body. The buffered
 * invoker and the SSE streamer both build their bodies here so defaults
 * (max_tokens, temperature), system handling, and multipart degradation can
 * never drift between the two paths.
 */
export function buildAnthropicMessagesRequestBody(
  options: TextModelInvocationOptions,
  input: {
    stream?: boolean
    requestDefaults?: AnthropicTransportConfig["requestDefaults"]
  } = {},
): Record<string, unknown> {
  const prompt = options.prompt
  assertAnthropicTextPrompt(prompt)
  const maxOutputTokens = options.maxOutputTokens ?? input.requestDefaults?.maxOutputTokens
  if (!Number.isSafeInteger(maxOutputTokens) || Number(maxOutputTokens) <= 0) {
    throw new Error(`anthropic_native_max_tokens_unavailable:${stripAnthropicPrefix(options.modelId)}`)
  }
  const temperature = input.requestDefaults?.omitSamplingParameters
    ? null
    : options.temperature ?? (
        input.requestDefaults?.temperature === undefined ? 0.1 : input.requestDefaults.temperature
      )
  return {
    model: stripAnthropicPrefix(options.modelId),
    max_tokens: maxOutputTokens,
    ...(temperature === null ? {} : { temperature }),
    system: options.systemInstruction,
    ...(input.stream ? { stream: true } : {}),
    messages: [{
      role: "user",
      content: serializeTextModelPromptForProvider(prompt),
    }],
  }
}

export async function invokeAnthropic(
  options: TextModelInvocationOptions,
  explicitTransport?: AnthropicTransportConfig,
  extraBody: Record<string, unknown> = {},
  dependencies: AnthropicRuntimeDependencies = {},
): Promise<TextModelInvocationResult> {
  return explicitTransport
    ? invokeAnthropicInConnection(options, explicitTransport, extraBody, dependencies)
    : runTextModelWithConnectionCredentials("anthropic", options, (signal) => invokeAnthropicInConnection({ ...options, signal }, undefined, extraBody, dependencies))
}

async function invokeAnthropicInConnection(
  options: TextModelInvocationOptions,
  explicitTransport: AnthropicTransportConfig | undefined,
  extraBody: Record<string, unknown>,
  dependencies: AnthropicRuntimeDependencies,
): Promise<TextModelInvocationResult> {
  throwIfAborted(options.signal)
  // Resolved before any other work so a missing credential still surfaces
  // ahead of prompt validation, exactly as the default-parameter form did.
  // It is resolved HERE rather than as a default parameter because the
  // default transport's capability lookup must inherit this call's outbound
  // door, and a default parameter cannot see a later parameter.
  const transport = explicitTransport ?? resolveDefaultAnthropicTransport(dependencies)
  assertAnthropicTextPrompt(options.prompt)
  const requestDefaults = await resolveAnthropicRequestDefaults(options, transport)
  throwIfAborted(options.signal)
  const stream = Boolean(
    transport.supportsStreaming
    && resolveAnthropicOutputDeltaObserver(options),
  )
  const outboundFetch = dependencies.outboundFetch ?? anthropicOutboundFetch
  assertCodevalancheConnectionRunCredentialsCurrent()
  const response = await outboundFetch(transport.baseUrl, {
    beforeDispatch: assertCodevalancheConnectionRunCredentialsCurrent,
    method: "POST",
    signal: options.signal,
    headers: buildAnthropicRequestHeaders(transport.apiKey, transport.authStyle),
    body: JSON.stringify(buildAnthropicInvocationBody(options, extraBody, stream, requestDefaults)),
  })
  if (!response.ok) {
    throw new Error(`Anthropic request failed with status ${response.status}: ${summarizeProviderErrorBody(await response.text())}`)
  }
  if (stream) {
    return readAnthropicMessageStream(response, options, transport)
  }
  const responseProvider = transport.usageProvider ?? "anthropic"
  const payload = (await readTextModelProviderJsonResponse(responseProvider, response)) as {
    id?: string
    content?: Array<{ type?: string; text?: string }>
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  const text = requireTextModelProviderResponseText(
    responseProvider,
    payload.content?.map((part) => part.text ?? "").join("") ?? "",
  )
  const counts = readAnthropicShapeUsageCounts(transport, payload, options.modelId)
  return {
    text,
    usage: buildTextModelUsage({
      provider: transport.usageProvider ?? "anthropic",
      modelId: transport.usageModelId ?? options.modelId,
      providerRequestId: counts.providerRequestId,
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      totalTokens: counts.totalTokens,
      cacheReadInputTokens: counts.cacheReadInputTokens,
      cacheCreationInputTokens: counts.cacheCreationInputTokens,
      cacheAccounting: counts.cacheAccounting,
    }),
  }
}

type AnthropicShapeUsageCounts = {
  providerRequestId: string | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cacheReadInputTokens: number | null
  cacheCreationInputTokens: number | null
  cacheAccounting: TextModelCacheAccountingSemantics
}

/**
 * THE buffered path's token reader. When the transport supplies the kernel's
 * usage door (`readReportedUsage`), every count comes from that door and no
 * inline field read may answer instead — an inline reader answering above an
 * intact door is exactly how a migrated family's cache buckets would silently
 * vanish while input/output kept matching. Without the hook, the historical
 * inline reads run byte-identically.
 *
 * Cache semantics come from `transport.cacheAccounting`, DECLARED by the caller
 * with vendor evidence, and default to `inclusive` when it is omitted. They are
 * never inferred from the payload: whether a response happens to carry cache
 * buckets says nothing about whether the vendor's `input_tokens` already counts
 * them. Anthropic's own Messages API has the vendor statement that ratifies
 * exclusive summation; a third-party endpoint that merely mimics the wire shape
 * does not inherit it, and Z.ai's published counter is inclusive. Reading
 * `exclusive` off bucket presence added cached tokens to a counter that already
 * contained them — measured at 2x input and 2x cost on a full-cache-hit turn —
 * and it hid itself, because under `exclusive` the subset invariant compares the
 * sum against its own parts and can never fire.
 */
function readAnthropicShapeUsageCounts(
  transport: AnthropicTransportConfig,
  payload: {
    id?: string
    usage?: unknown
  },
  modelId: string,
): AnthropicShapeUsageCounts {
  if (transport.readReportedUsage) {
    const result = transport.readReportedUsage(payload, modelId)
    const usage = result.status === "reported" ? result.usage : null
    return {
      // Identity is not usage: a usage-absent payload keeps its response id,
      // exactly as the pre-kernel path reported it.
      providerRequestId: usage?.providerRequestId ?? payload.id ?? null,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      totalTokens: usage?.totalTokens ?? null,
      cacheReadInputTokens: usage?.cacheReadInputTokens ?? null,
      cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? null,
      // Declared by the transport with vendor evidence, never read off the
      // payload. Absent = inclusive, the non-inflating reading.
      cacheAccounting: transport.cacheAccounting ?? "inclusive",
    }
  }
  const inline = (payload.usage ?? null) as {
    input_tokens?: unknown
    output_tokens?: unknown
  } | null
  return {
    providerRequestId: payload.id ?? null,
    inputTokens: normalizeTokenCount(inline?.input_tokens),
    outputTokens: normalizeTokenCount(inline?.output_tokens),
    totalTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    cacheAccounting: "inclusive",
  }
}

/**
 * Folds one SSE event's `usage` record onto the accumulated snapshot.
 *
 * Generic on purpose: it copies whatever numeric fields the event reported
 * without naming one, so the SPI parser stays the only reader of Anthropic's
 * token-field spellings. Only a REPORTED number overwrites — Anthropic's
 * `message_delta` carries a PARTIAL usage record (the running `output_tokens`),
 * and an event that omits a field must never erase what an earlier event
 * reported.
 */
function mergeAnthropicStreamUsage(
  previous: Record<string, unknown>,
  reported: unknown,
): Record<string, unknown> {
  if (typeof reported !== "object" || reported === null) return previous
  const merged: Record<string, unknown> = { ...previous }
  for (const [key, value] of Object.entries(reported)) {
    // A JSON body can carry a literal `__proto__` own key; keep it off the
    // accumulator rather than relying on the assignment being a silent no-op.
    if (key === "__proto__") continue
    if (typeof value === "number") merged[key] = value
  }
  return merged
}

async function resolveAnthropicRequestDefaults(
  options: TextModelInvocationOptions,
  transport: AnthropicTransportConfig,
): Promise<AnthropicTransportConfig["requestDefaults"]> {
  if (options.maxOutputTokens !== undefined || transport.requestDefaults?.maxOutputTokens !== undefined) {
    return transport.requestDefaults
  }
  const modelId = stripAnthropicPrefix(options.modelId)
  if (!transport.resolveNativeMaxOutputTokens) {
    throw new Error(`anthropic_native_max_tokens_unavailable:${modelId}`)
  }
  const maxOutputTokens = await withAbortSignal(transport.resolveNativeMaxOutputTokens(modelId, options.signal), options.signal)
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0) {
    throw new Error(`anthropic_native_max_tokens_invalid:${modelId}`)
  }
  return { ...transport.requestDefaults, maxOutputTokens }
}

async function resolveAnthropicModelMaxTokens(
  modelId: string,
  apiKey: string,
  outboundFetch: NonNullable<AnthropicRuntimeDependencies["outboundFetch"]>,
  signal?: AbortSignal,
): Promise<number> {
  const normalized = stripAnthropicPrefix(modelId)
  const cached = anthropicNativeMaxTokensCache.get(normalized)
  if (cached !== undefined) return cached
  const lookup = (async () => {
    assertCodevalancheConnectionRunCredentialsCurrent()
    const response = await outboundFetch(`${ANTHROPIC_MODELS_API_URL}/${encodeURIComponent(normalized)}`, {
      beforeDispatch: assertCodevalancheConnectionRunCredentialsCurrent,
      method: "GET",
      signal,
      headers: buildAnthropicRequestHeaders(apiKey),
    })
    if (!response.ok) {
      throw new Error(`anthropic_model_capability_unavailable:${normalized}:${response.status}`)
    }
    throwIfAborted(signal)
    const payload = await withAbortSignal(response.json(), signal) as { max_tokens?: unknown }
    if (!Number.isSafeInteger(payload.max_tokens) || Number(payload.max_tokens) <= 0) {
      throw new Error(`anthropic_model_capability_invalid:${normalized}`)
    }
    return Number(payload.max_tokens)
  })()
  const value = await lookup
  throwIfAborted(signal)
  anthropicNativeMaxTokensCache.set(normalized, value)
  return value
}

function buildAnthropicInvocationBody(
  options: TextModelInvocationOptions,
  extraBody: Record<string, unknown>,
  stream: boolean,
  requestDefaults?: AnthropicTransportConfig["requestDefaults"],
): Record<string, unknown> {
  const body = {
    ...buildAnthropicMessagesRequestBody(options, { requestDefaults }),
    ...extraBody,
  }
  // Streaming is transport-attested authority, not a caller/body hint. This
  // also prevents Anthropic-shaped third parties from enabling SSE by accident.
  if (stream) body.stream = true
  else delete body.stream
  return body
}

/**
 * The SSE reader accumulates the stream's usage into an Anthropic-shaped
 * SNAPSHOT — the same `{ id, usage }` record the buffered body carries — and
 * hands it to `readAnthropicShapeUsageCounts`, the SAME reader the buffered
 * path uses. Both paths therefore resolve the door, the cache buckets and the
 * declared cache semantics through one function; they cannot diverge without
 * that function changing for both at once.
 *
 * This closes a measured defect. While this reader hand-read
 * `input_tokens`/`output_tokens` and built its usage under the default
 * inclusive reading, one identical Anthropic turn (200 uncached + 50,000
 * cache-read input) published 50,200 input tokens buffered and 200 streamed —
 * a 251x under-report on a quota path, switched by nothing more visible than
 * whether a text-delta observer happened to be attached. Anthropic's own
 * statement ("Total input tokens in a request is the summation of
 * `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`")
 * makes 50,200 the only defensible number, and the buffered path already
 * published it. Pinned by "the buffered and streamed paths publish IDENTICAL
 * usage for the identical turn" in
 * `tests/ai-provider-anthropic-capability-spi.test.mts`.
 */
async function readAnthropicMessageStream(
  response: Response,
  options: TextModelInvocationOptions,
  transport: AnthropicTransportConfig,
): Promise<TextModelInvocationResult> {
  if (!response.body) {
    throw new Error("Anthropic streaming response did not include a readable body.")
  }
  let text = ""
  const usageSnapshot: { id?: string; usage: Record<string, unknown> } = { usage: {} }
  let completed = false

  try {
    for await (const item of readSseStream(response.body, {
      signal: options.signal,
      stopOnDone: false,
    })) {
      if (item.type === "done") continue
      const payload = parseAnthropicStreamJson(item.data) as {
        type?: string
        message?: { id?: string; usage?: unknown }
        delta?: { type?: string; text?: string }
        usage?: unknown
        error?: { message?: string } | string
      }
      const eventType = item.event || payload.type || ""
      if (eventType === "message_start") {
        if (typeof payload.message?.id === "string" && payload.message.id.trim()) {
          usageSnapshot.id = payload.message.id
        }
        usageSnapshot.usage = mergeAnthropicStreamUsage(
          usageSnapshot.usage,
          payload.message?.usage,
        )
        continue
      }
      if (
        eventType === "content_block_delta"
        && payload.delta?.type === "text_delta"
        && payload.delta.text
      ) {
        text += payload.delta.text
        resolveAnthropicOutputDeltaObserver(options)?.(payload.delta.text)
        continue
      }
      if (eventType === "message_delta") {
        usageSnapshot.usage = mergeAnthropicStreamUsage(usageSnapshot.usage, payload.usage)
        continue
      }
      if (eventType === "message_stop") {
        completed = true
        continue
      }
      if (eventType === "error") {
        const detail = typeof payload.error === "string"
          ? payload.error
          : payload.error?.message || "unknown provider error"
        throw new Error(`Anthropic stream failed: ${detail}`)
      }
      // `ping` and unknown future event types are intentionally ignored.
    }

    if (!completed) {
      throw new Error("Anthropic stream ended before message_stop.")
    }
  } catch (error) {
    if (!text) throw error
    const partialCounts = readAnthropicShapeUsageCounts(transport, usageSnapshot, options.modelId)
    throw new TextModelPartialOutputError({
      partialText: text,
      usage: buildTextModelUsage({
        provider: transport.usageProvider ?? "anthropic",
        modelId: transport.usageModelId ?? options.modelId,
        providerRequestId: partialCounts.providerRequestId,
        inputTokens: partialCounts.inputTokens,
        outputTokens: partialCounts.outputTokens,
        totalTokens: partialCounts.totalTokens,
        cacheReadInputTokens: partialCounts.cacheReadInputTokens,
        cacheCreationInputTokens: partialCounts.cacheCreationInputTokens,
        cacheAccounting: partialCounts.cacheAccounting,
      }),
      aborted: isAbortError(error) || options.signal?.aborted === true,
      cause: error,
    })
  }
  const counts = readAnthropicShapeUsageCounts(transport, usageSnapshot, options.modelId)
  return {
    text: requireTextModelProviderResponseText(
      transport.usageProvider ?? "anthropic",
      text,
    ),
    usage: buildTextModelUsage({
      provider: transport.usageProvider ?? "anthropic",
      modelId: transport.usageModelId ?? options.modelId,
      providerRequestId: counts.providerRequestId,
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      totalTokens: counts.totalTokens,
      cacheReadInputTokens: counts.cacheReadInputTokens,
      cacheCreationInputTokens: counts.cacheCreationInputTokens,
      cacheAccounting: counts.cacheAccounting,
    }),
  }
}

function resolveAnthropicOutputDeltaObserver(options: TextModelInvocationOptions) {
  return options.responseFormat === "json"
    ? options.onStructuredTextDelta
    : options.onTextDelta
}

function parseAnthropicStreamJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown
  } catch (error) {
    throw new Error(`Anthropic stream returned invalid JSON: ${
      error instanceof Error ? error.message : String(error)
    }`)
  }
}

function assertAnthropicTextPrompt(
  prompt: TextModelInvocationOptions["prompt"],
): asserts prompt is Parameters<typeof serializeTextModelPromptForProvider>[0] {
  if (!isTextModelTextPrompt(prompt)) {
    throw new Error(
      "anthropic_multipart_unsupported: Anthropic BYOK text transport cannot read attachments.",
    )
  }
}

function stripAnthropicPrefix(modelId: string) {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && selection.driverId === "anthropic"
    ? selection.modelId
    : modelId.trim()
}
