import type { ModelStreamInput } from "../../generated/contracts/engine-transfer-inputs.ts"
import type { CodevalancheDesktopFetchLike } from "./codevalancheDesktopLocalModelDiscoveryClient.ts"
import type { TextModelProviderFailure } from "../../ai/textModelProviderError.ts"
import { readStringField } from "../../ai/textModelUsage.ts"
import {
  attachCodevalancheDesktopLocalAiDiagnostics,
  attachCodevalancheDesktopLocalAiResponseDiagnostics,
  buildCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot,
} from "./codevalancheDesktopLocalAiDiagnostics.ts"
import {
  CODEVALANCHE_LOCAL_AI_MAX_RETRY_AFTER_MS,
  shouldRetryCodevalancheDesktopLocalAiInvocationAfterEngineRestart,
  shouldRetryCodevalancheDesktopLocalAiInvocationAfterRetryAfter,
  sleepCodevalancheDesktopLocalAiRetryAfterDelay,
  waitForCodevalancheDesktopLocalAiEngineRestart,
} from "./codevalancheDesktopLocalAiRecovery.ts"
import { resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl } from "./codevalancheDesktopManagedLocalEngineTrust.ts"
import { codevalancheDesktopLocalEngineHostOwnsProcess } from "./codevalancheDesktopLocalEngineStartupPolicy.ts"
import {
  assertCodevalancheDesktopLocalEngineWireDialectHandled,
  readCodevalancheDesktopLocalEngineWireDialect,
} from "./codevalancheDesktopLocalEngineWireDialect.ts"
import {
  createCodevalancheDesktopLocalAiFetchAbort,
  DEFAULT_LOCAL_AI_FIRST_CHUNK_TIMEOUT_MS,
  parseCodevalancheDesktopLocalAiStreamingResponse,
  readCodevalancheLocalTerminalUsageMetrics,
  readLocalOpenAiCompatibleUsageCounts,
} from "./codevalancheDesktopLocalAiStreaming.ts"

export {
  fetchCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot,
} from "./codevalancheDesktopLocalAiDiagnostics.ts"
/**
 * The local engines this client can drive. `llama-server` is the EngineHost
 * contract's Rust-supervised llama-server backend:
 * Codevalanche owns its process, and it speaks the same OpenAI-compatible wire this
 * client already drives, so it needs no second transport — only the lifecycle
 * half, which is keyed on the startup-policy declaration.
 *
 * Not to be confused with the catalog's provider-identity vocabulary
 * (`CODEVALANCHE_PROVIDER_DRIVER_IDS`) or the model-id routing vocabulary
 * (`LOCAL_AI_TEXT_PROVIDER_IDS`): llama-server is deliberately in neither yet,
 * because nothing in the shipped desktop can launch a llama-server binary, and
 * a user-selectable provider that cannot start would be a lie.
 */
export type CodevalancheDesktopLocalAiProvider =
  | "creator-local"
  | "llama-server"
  | "lmstudio"
  | "openai-compatible-local"

type CodevalancheDesktopLocalAiMessage = {
  role: "system" | "user" | "assistant"
  content: string
}

export type CodevalancheDesktopLocalAiInvocationRequest = {
  provider: CodevalancheDesktopLocalAiProvider
  baseUrl: string
  modelId: string
  messages: CodevalancheDesktopLocalAiMessage[]
  temperature?: number
  maxTokens?: number
  maxContextTokens?: number
  reasoningEffort?: "low" | "medium" | "high" | "extra_high"
  /**
   * JSON-mode hint for OpenAI-compatible endpoints. Codevalanche Local deliberately
   * does not force llama.cpp grammar here; callers normalize and validate the
   * response after generation. OpenAI-compatible endpoints (LM Studio, vLLM) get
   * `response_format: { type: "json_object" }`. This is a hint, not a
   * guarantee — callers must still validate the output.
   */
  responseFormat?: "json"
}

export type CodevalancheDesktopLocalAiInvocationResult = {
  ok: boolean
  text: string
  error: string | null
  /**
   * What the model emitted on `reasoning_content`, kept OUT of `text`.
   *
   * A separate field rather than a prefix on the answer, because the repo
   * already decided that reasoning is not answer: moonshot's runtime states
   * that `reasoning_content` "is deliberately ignored. V1 never displays it and
   * never claims preserved reasoning", and both the Kimi conformance and the
   * OpenAI streaming tests pin that a reasoning delta never becomes visible
   * text. Folding it into `text` here would put a model's private chain of
   * thought in the user's answer bubble and contradict two shipped providers.
   *
   * It is READ rather than discarded because discarding it is what made a
   * 400-token gemma-4-12B generation indistinguishable from a dead engine.
   */
  reasoningText?: string
  usage?: CodevalancheDesktopLocalAiInvocationUsage
  providerFailure?: TextModelProviderFailure
  diagnostics?: Record<string, unknown> | null
}

export type CodevalancheDesktopLocalAiInvocationUsage = {
  providerRequestId: string | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
}

export type CodevalancheDesktopLocalAiInvocationDelta = {
  text: string
  done: boolean
  /**
   * Streamed `reasoning_content`, on its own channel. A consumer that renders
   * only `text` is unchanged by this field's arrival; a consumer that wants to
   * show thinking can, without the transport deciding for it. `text` stays the
   * answer and nothing else.
   */
  reasoningText?: string
  error?: string
  diagnostics?: Record<string, unknown> | null
}

export type CodevalancheDesktopLocalAiInvocationOptions = {
  onDelta?: (delta: CodevalancheDesktopLocalAiInvocationDelta) => void
  requestTimeoutMs?: number
  firstChunkTimeoutMs?: number
  interTokenTimeoutMs?: number
  captureDiagnostics?: boolean
  diagnosticsTimeoutMs?: number
  ensureEngineStarted?: () => Promise<unknown>
  signal?: AbortSignal
}

export type CodevalancheDesktopLocalAiInvocationEndpoint = {
  url: string
  headers: Record<string, string>
}

type JsonRecord = Record<string, unknown>

export function buildCodevalancheDesktopLocalAiInvocationEndpoint(
  provider: CodevalancheDesktopLocalAiProvider,
  baseUrl: string
): CodevalancheDesktopLocalAiInvocationEndpoint {
  const normalizedBase = baseUrl.replace(/\/+$/, "")
  // WIRE-DIALECT decision, read from the declaration rather than from the
  // provider-id literal: the chat path belongs to the dialect, not to the name
  // of the one engine that speaks it today.
  const dialect = readCodevalancheDesktopLocalEngineWireDialect(provider)
  if (dialect === "codevalanche-native") {
    return {
      url: `${normalizedBase}/api/chat`,
      headers: { "Content-Type": "application/json" }
    }
  }
  if (dialect !== null && dialect !== "openai-compatible") {
    assertCodevalancheDesktopLocalEngineWireDialectHandled(dialect, "buildCodevalancheDesktopLocalAiInvocationEndpoint")
  }
  // openai-compatible (lmstudio, openai-compatible-local, llama-server) and an
  // id this build declares no dialect for, which reached this same branch
  // before the dialect was declared and still does. A configured base URL may
  // already end in /v1 (LM Studio docs show it both ways) — avoid /v1/v1.
  const baseWithoutV1 = normalizedBase.replace(/\/v1$/i, "")
  return {
    url: `${baseWithoutV1}/v1/chat/completions`,
    headers: { "Content-Type": "application/json" }
  }
}

export function buildCodevalancheLocalChatRequestPayload(request: CodevalancheDesktopLocalAiInvocationRequest): JsonRecord & ModelStreamInput {
  const modelId = requireConcreteCodevalancheDesktopLocalAiModelId(request.modelId)
  return {
    model: modelId,
    messages: request.messages,
    stream: true,
    keep_alive: "30s",
    options: {
      temperature: request.temperature,
      num_predict: request.maxTokens,
      num_ctx: request.maxContextTokens,
      reasoning_effort: request.reasoningEffort,
    }
  }
}

/**
 * `modelId` is the requested model, carried only so the capability kernel's
 * parser door receives the input its contract defines (`{ modelId, payload }`).
 * The Codevalanche Local parser does not branch on it — but the door is shared with
 * families whose parsers do, and threading the real id here keeps this path
 * from being the one that hands the door a placeholder.
 */
export function parseCodevalancheLocalChatResponse(
  json: unknown,
  modelId: string,
): CodevalancheDesktopLocalAiInvocationResult {
  const record = isRecord(json) ? json : null
  const message = isRecord(record?.message) ? record.message : null
  if (typeof message?.content === "string") {
    // Same measured counts as the streamed terminal frame, through the same
    // ONE door call; the engine does not publish a request id, so it stays
    // null rather than being invented.
    const tokens = readCodevalancheLocalTerminalUsageMetrics(record, modelId)
    return {
      ok: true,
      text: message.content,
      error: null,
      ...(tokens ? { usage: { providerRequestId: null, ...tokens } } : {}),
    }
  }
  return {
    ok: false,
    text: "",
    error: "Malformed Codevalanche Local chat response"
  }
}

export function buildOpenAiCompatibleChatRequestPayload(request: CodevalancheDesktopLocalAiInvocationRequest): JsonRecord {
  const modelId = requireConcreteCodevalancheDesktopLocalAiModelId(request.modelId)
  return {
    model: modelId,
    messages: request.messages,
    stream: true,
    temperature: request.temperature,
    max_tokens: request.maxTokens,
    ...(request.reasoningEffort ? { reasoning: { effort: normalizeOpenAiCompatibleReasoningEffort(request.reasoningEffort) } } : {}),
    ...(request.responseFormat === "json" ? { response_format: { type: "json_object" } } : {})
  }
}

function normalizeOpenAiCompatibleReasoningEffort(
  effort: NonNullable<CodevalancheDesktopLocalAiInvocationRequest["reasoningEffort"]>,
): "low" | "medium" | "high" {
  return effort === "extra_high" ? "high" : effort
}

/**
 * `provider` and `modelId` are the transport identity this body arrived on.
 * They are threaded here so the buffered path reads its token counts through
 * the SAME capability-kernel door — and the same family declaration — as the
 * streamed path. A body cannot say which local family produced it (every
 * OpenAI-compatible server emits the same shape), so the identity has to come
 * from the request; taking it from the payload would be a guess, and taking it
 * from nowhere is how the two paths drift apart.
 */
export function parseOpenAiCompatibleChatResponse(
  json: unknown,
  provider: CodevalancheDesktopLocalAiProvider,
  modelId: string,
): CodevalancheDesktopLocalAiInvocationResult {
  const record = isRecord(json) ? json : null
  const firstChoice = Array.isArray(record?.choices) ? record.choices[0] : null
  const choice = isRecord(firstChoice) ? firstChoice : null
  const message = isRecord(choice?.message) ? choice.message : null
  const usage = readOpenAiCompatibleInvocationUsage(record, choice, provider, modelId)
  if (
    typeof message?.content === "string"
  ) {
    return {
      ok: true,
      text: message.content,
      error: null,
      ...(usage ? { usage } : {}),
    }
  }
  return {
    ok: false,
    text: "",
    error: "Malformed OpenAI-compatible chat response"
  }
}

/**
 * The nesting SELECTION (top-level `usage` beats the selected choice's) stays
 * here; what the selected record MEANS is the family parser's answer, read
 * through the kernel door by `readLocalOpenAiCompatibleUsageCounts` — the same
 * one call the streamed frames use.
 *
 * Response identity is read OUTSIDE the door on purpose: a body that reported
 * no readable token still identifies its request, and losing that identity
 * because usage was absent would be the door taking down a fact it was never
 * asked about.
 */
function readOpenAiCompatibleInvocationUsage(
  record: JsonRecord | null,
  choice: JsonRecord | null,
  provider: CodevalancheDesktopLocalAiProvider,
  modelId: string,
): CodevalancheDesktopLocalAiInvocationUsage | null {
  const topLevelUsage = hasOwnProperty(record, "usage") ? record!.usage : undefined
  const selectedChoiceUsage = hasOwnProperty(choice, "usage") ? choice!.usage : undefined
  const rawUsage = topLevelUsage !== undefined ? topLevelUsage : selectedChoiceUsage
  const providerRequestId = readStringField(record, ["id", "response_id"])
  if (rawUsage === undefined && providerRequestId === null) return null

  return {
    providerRequestId,
    ...readLocalOpenAiCompatibleUsageCounts(provider, rawUsage, modelId),
  }
}

/**
 * Key-shaped token redaction for text that came back FROM the endpoint.
 *
 * WHOSE KEY, AND FROM WHERE — stated precisely, because the looser reading
 * overstates what this defends. Codevalanche sends NO credential on this seam:
 * `buildCodevalancheDesktopLocalAiInvocationEndpoint` builds `Content-Type` and
 * nothing else for both `lmstudio` and `openai-compatible-local`, and the
 * discovery GET sends no headers at all. An endpoint therefore cannot echo the
 * CALLER's credential back, because there is none to echo. What it can do is
 * put a key of its OWN in an error body — a relay or gateway rejecting its
 * upstream key is the routine case — and that body is what reaches Codevalanche's
 * logs and UI. That is the exposure this rule closes, and it is narrower than
 * "a whole-secret leak" but real.
 *
 * SCOPE, MEASURED RATHER THAN ASSUMED. Only `result.error` is sanitized.
 * `text` deliberately is not: it is model output, and redacting it would
 * corrupt legitimate content — a user asking the model to explain key formats
 * would get `[REDACTED]` back. So a key echoed into completion CONTENT reaches
 * the caller intact. That is a deliberate boundary, not an oversight, and it is
 * pinned by a test so that moving it has to be a decision.
 *
 * The separator class is the whole point. The previous pattern was
 * `sk-[a-zA-Z0-9]+`, which stops at the first `-` or `_` — so an endpoint that
 * echoed a modern `sk-proj-…` or an OpenRouter `sk-or-v1-…` key surfaced as
 * `[REDACTED]-AbCd…`, with every entropy-bearing character after the prefix
 * still readable. Redacting the prefix while leaving the secret is worse than
 * not redacting at all, because the result LOOKS handled.
 *
 * Reproduced before the change (synthetic fixture keys, never real):
 *   sk-proj-AbCd1234EfGh5678IjKl9012MnOp -> "[REDACTED]-AbCd1234EfGh5678IjKl9012MnOp"
 *   sk-or-v1-9f8e7d6c5b4a3928171615141312 -> "[REDACTED]-v1-9f8e7d6c5b4a3928171615141312"
 *   gsk_LIVEgroqkey0123456789abcdefXYZ    -> not redacted at all
 *
 * The prefixes are the ones that actually reach this seam: `sk-` (OpenAI and
 * every OpenAI-compatible relay that copies its grammar) and `gsk_` (Groq,
 * a routinely-configured OpenAI-compatible endpoint). The token body may now
 * contain `-` and `_` but must still start and end on an alphanumeric, so a
 * trailing separator or quote is not swallowed.
 *
 * THE `i` FLAG IS LOAD-BEARING and was once lost. The expression this replaced
 * carried `/gi`; the first version of the widened rule carried only `/g`, which
 * silently NARROWED it — `SK-…`, `Sk-…` and `GSK_…` went from fully redacted to
 * fully readable while the fix was being reported as a strengthening. The
 * character classes are already case-covering, so `i` changes exactly one
 * thing: the prefix match. Removing it re-opens that regression, and the
 * conformance tier now derives upper- and mixed-case fixtures at runtime to
 * make sure the loss cannot go unnoticed a second time.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_KEY_SHAPED_TOKEN =
  /\b(?:sk|gsk)[-_][A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?/gi

function sanitizeCodevalancheDesktopLocalAiInvocationResult(
  result: CodevalancheDesktopLocalAiInvocationResult
): CodevalancheDesktopLocalAiInvocationResult {
  let error = result.error
  if (error) {
    error = error
      .replace(CODEVALANCHE_DESKTOP_LOCAL_AI_KEY_SHAPED_TOKEN, "[REDACTED]")
      .replace(/_KEY|_TOKEN|_SECRET/gi, "[REDACTED]")
  }
  return {
    ...result,
    error
  }
}

export async function invokeCodevalancheDesktopLocalAiModel(
  request: CodevalancheDesktopLocalAiInvocationRequest,
  fetchImpl: CodevalancheDesktopFetchLike,
  options: CodevalancheDesktopLocalAiInvocationOptions = {},
): Promise<CodevalancheDesktopLocalAiInvocationResult> {
  if (!isConcreteCodevalancheDesktopLocalAiModelId(request.modelId)) {
    return sanitizeCodevalancheDesktopLocalAiInvocationResult({
      ok: false,
      text: "",
      error: "Local AI invocation requires a concrete discovered model; Auto/setup placeholders are not executable.",
    })
  }
  if (options.signal?.aborted) {
    return sanitizeCodevalancheDesktopLocalAiInvocationResult({
      ok: false,
      text: "",
      error: "Local AI invocation aborted before request started",
    })
  }

  const endpoint = buildCodevalancheDesktopLocalAiInvocationEndpoint(request.provider, request.baseUrl)
  let payload: JsonRecord
  // WIRE-DIALECT decision: the request BODY shape is the dialect's, not the
  // provider id's. `num_ctx`/`keep_alive` exist only on the codevalanche-native
  // wire; `max_tokens` only on the OpenAI-compatible one.
  const requestDialect = readCodevalancheDesktopLocalEngineWireDialect(request.provider)
  if (requestDialect === "codevalanche-native") {
    payload = buildCodevalancheLocalChatRequestPayload(request)
  } else {
    if (requestDialect !== null && requestDialect !== "openai-compatible") {
      assertCodevalancheDesktopLocalEngineWireDialectHandled(requestDialect, "invokeCodevalancheDesktopLocalAiModel request payload")
    }
    payload = buildOpenAiCompatibleChatRequestPayload(request)
  }

  if (codevalancheDesktopLocalEngineHostOwnsProcess(request.provider) && options.ensureEngineStarted) {
    try {
      await options.ensureEngineStarted()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return sanitizeCodevalancheDesktopLocalAiInvocationResult({
        ok: false,
        text: "",
        error: `Codevalanche Local AI Engine could not start: ${message}`,
      })
    }
    if (options.signal?.aborted) {
      return sanitizeCodevalancheDesktopLocalAiInvocationResult({
        ok: false,
        text: "",
        error: "Local AI invocation aborted before request started",
      })
    }
  }

  // Resolved after the engine had its chance to start: the grant lives in the
  // lock the engine writes, so asking earlier would read an absent file. No
  // grant means the call is abandoned, never sent unauthenticated.
  const engineAuthHeaders = await resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl(request.baseUrl)
  if (!engineAuthHeaders) {
    return sanitizeCodevalancheDesktopLocalAiInvocationResult({
      ok: false,
      text: "",
      error: "Codevalanche Local AI Engine is not running.",
    })
  }
  Object.assign(endpoint.headers, engineAuthHeaders)

  // The retry BUDGET is a lifecycle capability too, and it was the last
  // provider-id literal standing in this path: with a budget of 1,
  // `attemptIndex + 1 >= maxAttempts` refuses on the first attempt, so a second
  // self-managed engine got no restart retry however the recovery predicates
  // answered. An engine Codevalanche owns may be restarted and retried once; an
  // external engine is the user's process and gets a single attempt, exactly as
  // before.
  const maxAttempts = codevalancheDesktopLocalEngineHostOwnsProcess(request.provider) ? 2 : 1
  let latestResult: CodevalancheDesktopLocalAiInvocationResult | null = null
  let outputCommitted = false
  const attemptOptions = options.onDelta
    ? {
        ...options,
        onDelta(delta: CodevalancheDesktopLocalAiInvocationDelta) {
          if (delta.text) outputCommitted = true
          options.onDelta?.(delta)
        },
      }
    : options
  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
    const result = await invokeCodevalancheDesktopLocalAiModelOnce(request, endpoint, payload, fetchImpl, attemptOptions)
    latestResult = result
    if (!outputCommitted && shouldRetryCodevalancheDesktopLocalAiInvocationAfterEngineRestart(request, result, attemptIndex, maxAttempts)) {
      const ready = await waitForCodevalancheDesktopLocalAiEngineRestart(
        request,
        fetchImpl,
        options.signal,
        options.ensureEngineStarted,
      )
      if (!ready || options.signal?.aborted) return result
      continue
    }
    const retryAfterMs = readCodevalancheDesktopLocalAiRetryAfterMsFromDiagnostics(result)
    if (!outputCommitted && shouldRetryCodevalancheDesktopLocalAiInvocationAfterRetryAfter(request, result, retryAfterMs, attemptIndex, maxAttempts)) {
      const slept = await sleepCodevalancheDesktopLocalAiRetryAfterDelay(retryAfterMs ?? 0, options.signal)
      if (!slept || options.signal?.aborted) return result
      continue
    }
    return result
  }
  return latestResult ?? sanitizeCodevalancheDesktopLocalAiInvocationResult({
    ok: false,
    text: "",
    error: "Local AI invocation failed before a request attempt was recorded.",
  })
}

function isConcreteCodevalancheDesktopLocalAiModelId(modelId: string | null | undefined): boolean {
  const normalized = modelId?.trim().toLowerCase()
  return Boolean(
    normalized &&
    normalized !== "auto" &&
    normalized !== "local-auto" &&
    !normalized.endsWith(":local-auto"),
  )
}

function requireConcreteCodevalancheDesktopLocalAiModelId(modelId: string | null | undefined): string {
  if (!isConcreteCodevalancheDesktopLocalAiModelId(modelId)) {
    throw new Error("Local AI request requires a concrete discovered model; Auto/setup placeholders are not executable.")
  }
  return modelId!.trim()
}

async function invokeCodevalancheDesktopLocalAiModelOnce(
  request: CodevalancheDesktopLocalAiInvocationRequest,
  endpoint: CodevalancheDesktopLocalAiInvocationEndpoint,
  payload: JsonRecord,
  fetchImpl: CodevalancheDesktopFetchLike,
  options: CodevalancheDesktopLocalAiInvocationOptions,
): Promise<CodevalancheDesktopLocalAiInvocationResult> {
  const fetchAbort = createCodevalancheDesktopLocalAiFetchAbort(
    options.signal,
    options.requestTimeoutMs ?? options.firstChunkTimeoutMs ?? DEFAULT_LOCAL_AI_FIRST_CHUNK_TIMEOUT_MS,
  )
  try {
    const fetchOptions = {
      method: "POST",
      redirect: "error" as const,
      headers: endpoint.headers,
      body: JSON.stringify(payload),
      signal: fetchAbort.signal,
    }
    const res = await fetchImpl(endpoint.url, fetchOptions)
    // The header deadline ends here; caller cancellation still owns this
    // response body until parsing/cleanup finishes.
    fetchAbort.clearDeadline()

    if (!res.ok) {
      const errorBody = await readCodevalancheDesktopLocalAiErrorBody(res)
      const retryAfterMs = readCodevalancheDesktopLocalAiRetryAfterMs(res)
      return sanitizeCodevalancheDesktopLocalAiInvocationResult({
        ok: false,
        text: "",
        error: `Local AI invocation failed with status: ${res.status ?? "unknown"}${errorBody ? `: ${errorBody}` : ""}`,
        ...(
          retryAfterMs !== null
            ? { diagnostics: { httpStatus: res.status ?? null, retryAfterMs } }
            : {}
        ),
      })
    }

    const streamParsed = await parseCodevalancheDesktopLocalAiStreamingResponse(
      res as { body?: ReadableStream<Uint8Array> | null },
      request.provider,
      request.modelId,
      options.captureDiagnostics === true,
      buildCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot,
      options.onDelta,
      options.firstChunkTimeoutMs,
      options.interTokenTimeoutMs,
      options.signal,
    )
    if (streamParsed) {
      if (options.signal?.aborted) return sanitizeCodevalancheDesktopLocalAiInvocationResult(streamParsed)
      return await attachCodevalancheDesktopLocalAiDiagnostics(
        request,
        fetchImpl,
        options,
        sanitizeCodevalancheDesktopLocalAiInvocationResult(streamParsed),
      )
    }

    const json = await res.json()
    let parsed: CodevalancheDesktopLocalAiInvocationResult
    
    // WIRE-DIALECT decision: which parser can read this body at all. A
    // codevalanche-native body carries `message.content`; an OpenAI-compatible one
    // carries `choices[].message`. Reading one with the other's parser is the
    // silent-misroute this reads the declaration to prevent.
    const responseDialect = readCodevalancheDesktopLocalEngineWireDialect(request.provider)
    if (responseDialect === "codevalanche-native") {
      parsed = parseCodevalancheLocalChatResponse(json, request.modelId)
      if (options.captureDiagnostics) {
        parsed = attachCodevalancheDesktopLocalAiResponseDiagnostics(request.modelId, parsed, json)
      }
    } else {
      if (responseDialect !== null && responseDialect !== "openai-compatible") {
        assertCodevalancheDesktopLocalEngineWireDialectHandled(responseDialect, "invokeCodevalancheDesktopLocalAiModelOnce response parse")
      }
      parsed = parseOpenAiCompatibleChatResponse(json, request.provider, request.modelId)
    }

    return await attachCodevalancheDesktopLocalAiDiagnostics(
      request,
      fetchImpl,
      options,
      sanitizeCodevalancheDesktopLocalAiInvocationResult(parsed),
    )
  } catch (err: unknown) {
    if (fetchAbort.timedOut) {
      return sanitizeCodevalancheDesktopLocalAiInvocationResult({
        ok: false,
        text: "",
        error: `Local AI invocation timed out waiting for a response after ${fetchAbort.timeoutMs}ms`,
      })
    }
    if (options.signal?.aborted) {
      return sanitizeCodevalancheDesktopLocalAiInvocationResult({
        ok: false,
        text: "",
        error: "Local AI invocation aborted",
      })
    }
    const message = err instanceof Error ? err.message : String(err)
    return sanitizeCodevalancheDesktopLocalAiInvocationResult({
      ok: false,
      text: "",
      error: `Local AI invocation error: ${message}`
    })
  } finally { fetchAbort.dispose() }
}

async function readCodevalancheDesktopLocalAiErrorBody(response: {
  text?: () => Promise<string>
  json?: () => Promise<unknown>
}): Promise<string> {
  try {
    const text = typeof response.text === "function"
      ? await response.text()
      : JSON.stringify(await response.json?.().catch(() => ({})) ?? {})
    if (!text.trim()) return ""
    const parsed = JSON.parse(text) as unknown
    if (isRecord(parsed)) {
      const error = parsed.error
      if (typeof error === "string" && error.trim()) return error.trim().slice(0, 500)
      const message = parsed.message
      if (typeof message === "string" && message.trim()) return message.trim().slice(0, 500)
    }
    return text.trim().slice(0, 500)
  } catch {
    return ""
  }
}

function readCodevalancheDesktopLocalAiRetryAfterMs(response: unknown): number | null {
  if (!isRecord(response)) return null
  const headers = response.headers
  if (!isRecord(headers) || typeof headers.get !== "function") return null
  const getHeader = headers.get as (name: string) => string | null
  const raw = getHeader.call(headers, "Retry-After") ?? getHeader.call(headers, "retry-after") ?? null
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(CODEVALANCHE_LOCAL_AI_MAX_RETRY_AFTER_MS, Math.round(seconds * 1000))
  }
  const retryAt = Date.parse(raw)
  if (!Number.isFinite(retryAt)) return null
  return Math.min(CODEVALANCHE_LOCAL_AI_MAX_RETRY_AFTER_MS, Math.max(0, retryAt - Date.now()))
}

function readCodevalancheDesktopLocalAiRetryAfterMsFromDiagnostics(
  result: CodevalancheDesktopLocalAiInvocationResult,
): number | null {
  const retryAfterMs = result.diagnostics?.retryAfterMs
  return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? Math.min(CODEVALANCHE_LOCAL_AI_MAX_RETRY_AFTER_MS, retryAfterMs)
    : null
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function hasOwnProperty(record: JsonRecord | null, key: string): boolean {
  return record !== null && Object.prototype.hasOwnProperty.call(record, key)
}
