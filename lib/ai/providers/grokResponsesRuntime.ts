import { throwIfAborted } from "../abort.ts"
import {
  isTextModelPartialOutputError,
  TextModelPartialOutputError,
} from "../textModelPartialOutputError.ts"
import {
  classifyCodevalancheModelSelection,
  type CodevalancheModelSelection,
} from "../codevalancheProviderContracts.ts"
import {
  isTextModelMultipartPrompt,
  isTextModelTextPrompt,
  serializeTextModelPromptForProvider,
} from "../textModelMessages.ts"
import { assertCodevalancheConnectionRunCredentialsCurrent, readCodevalancheConnectionRunCredential } from "../../desktop/codevalancheConnectionsRunCredentials.ts"
import { runTextModelWithConnectionCredentials } from "./connectionHttpCredentials.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
  TextModelUsage,
} from "../textModelTypes.ts"
import { stripProviderPrefix, resolveTextModelProviderId } from "../textModelProviderIds.ts"
import type { CodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityKernel.ts"
import { parseCodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityRegistry.ts"
import {
  buildTextModelUsage,
  readStringField,
} from "../textModelUsage.ts"
import { readSseStream } from "./sseStream.ts"
import type { ProviderFailureClass } from "./retryPolicy.ts"
import {
  createCodevalancheOutboundFetch,
  CodevalancheOutboundHttpError,
  type CodevalancheOutboundFetchInit,
} from "../../runtime/codevalancheOutboundHttpClient.ts"

const GROK_RESPONSES_ENDPOINT = "https://api.x.ai/v1/responses"

/**
 * The one attested xAI text route Codevalanche ships.
 *
 * Model identity lives in the browser-safe contract beside this file, because
 * the picker and Settings need it and must not reach transport or pricing to
 * get it. Re-exported here so existing server-side importers keep one name.
 *
 * Chat Completions is published as a LEGACY endpoint by xAI; POST /v1/responses
 * is the current wire format, which is why this route is not built on the
 * shared OpenAI chat-completions adapter.
 *
 * grok-4.5 documents function calling, structured outputs, image input and
 * reasoning. Codevalanche consumes none of them here, so none is declared: this
 * route stays text chat + streaming and refuses the rest with named codes.
 */
export {
  GROK_4_5_API_MODEL_ID,
  GROK_4_5_CONTEXT_WINDOW_TOKENS,
  GROK_4_5_MODEL_ID,
} from "./grokModelContract.ts"
const DEFAULT_GROK_RESPONSES_TIMEOUT_MS = 30_000
const GROK_RESPONSES_TOTAL_TIMEOUT_MS = 300_000

const MAX_GROK_RETRY_AFTER_MS = 86_400_000
const grokOutboundFetch = createCodevalancheOutboundFetch("remote_api")

export type GrokResponsesRuntimeDependencies = {
  readonly outboundFetch?: (
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ) => Promise<Response>
}

type GrokResponsesTimeoutPhase =
  | "response_headers"
  | "json_body"
  | "sse_idle"
  | "total"

export type GrokResponsesErrorCode =
  | "grok_api_key_missing"
  | "grok_model_mismatch"
  | "grok_terminal_model_mismatch"
  | "grok_json_schema_unsupported"
  | "grok_tool_calling_unsupported"
  | "grok_multipart_unsupported"
  | "grok_reasoning_unsupported"
  | "grok_option_unsupported"
  | "grok_http_error"
  | "grok_network_error"
  | "grok_timeout"
  | "grok_response_invalid"
  | "grok_stream_incomplete"

export class GrokResponsesError extends Error {
  readonly code: GrokResponsesErrorCode
  readonly failureClass: ProviderFailureClass
  readonly retryable: boolean
  readonly status: number | null
  readonly retryAfterMs: number | null
  readonly timeoutPhase: GrokResponsesTimeoutPhase | null

  constructor(
    code: GrokResponsesErrorCode,
    detail: string,
    evidence: {
      failureClass?: ProviderFailureClass
      retryable?: boolean
      status?: number | null
      retryAfterMs?: number | null
      timeoutPhase?: GrokResponsesTimeoutPhase | null
      cause?: unknown
    } = {},
  ) {
    super(`${code}: ${detail}`)
    this.name = "GrokResponsesError"
    this.code = code
    this.failureClass = evidence.failureClass ?? "unknown"
    this.retryable = evidence.retryable ?? false
    this.status = evidence.status ?? null
    this.retryAfterMs = evidence.retryAfterMs ?? null
    this.timeoutPhase = evidence.timeoutPhase ?? null
    if (evidence.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        configurable: true,
        enumerable: false,
        value: evidence.cause,
        writable: true,
      })
    }
  }
}

type GrokResponsesTerminal = Record<string, unknown>

type GrokResponsesRequestBody = {
  model: string
  instructions?: string
  input: Array<{
    role: "user"
    content: Array<{ type: "input_text"; text: string }>
  }>
  stream?: true
  max_output_tokens?: number
  temperature?: number
}

export async function invokeGrokResponsesTextModel(
  options: TextModelInvocationOptions,
  dependencies: GrokResponsesRuntimeDependencies = {},
): Promise<TextModelInvocationResult> {
  assertGrokTextInvocation(options)
  return runTextModelWithConnectionCredentials("grok", options, (signal) => invokeGrokInConnection({ ...options, signal }, dependencies))
}

async function invokeGrokInConnection(
  options: TextModelInvocationOptions,
  dependencies: GrokResponsesRuntimeDependencies,
): Promise<TextModelInvocationResult> {
  const selection = assertGrokTextInvocation(options)
  throwIfAborted(options.signal)

  const apiKey = readCodevalancheConnectionRunCredential("grok")
  if (!apiKey) {
    throw new GrokResponsesError("grok_api_key_missing", "XAI_API_KEY is missing.")
  }

  const requestBody = JSON.stringify(buildGrokResponsesRequestBody(options))
  const deadlines = createGrokResponsesDeadlines()
  const combined = combineAbortSignals(options.signal, deadlines.signal)
  let responseHeadersReceived = false
  deadlines.armPhase("response_headers")

  try {
    assertCodevalancheConnectionRunCredentialsCurrent()
    const response = await (dependencies.outboundFetch ?? grokOutboundFetch)(GROK_RESPONSES_ENDPOINT, {
      beforeDispatch: assertCodevalancheConnectionRunCredentialsCurrent,
      method: "POST",
      redirect: "error",
      signal: combined.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: requestBody,
    })
    responseHeadersReceived = true
    deadlines.clearPhase()

    if (!response.ok) {
      const error = createGrokHttpError(response)
      await response.body?.cancel().catch(() => undefined)
      throw error
    }

    if (options.onTextDelta) {
      deadlines.armPhase("sse_idle")
      const result = await readGrokResponsesStream(
        response,
        options,
        selection,
        {
          signal: combined.signal,
          onCompleteEvent: () => deadlines.armPhase("sse_idle"),
        },
      )
      deadlines.clearPhase()
      return result
    }

    deadlines.armPhase("json_body")
    const payload = await readJsonResponse(response)
    deadlines.clearPhase()
    return finalizeGrokResponsesResult({
      terminal: payload,
      streamedText: "",
      options,
      selection,
    })
  } catch (error) {
    if (isTextModelPartialOutputError(error)) {
      throw error
    }
    assertCodevalancheConnectionRunCredentialsCurrent()
    if (options.signal?.aborted) {
      throwIfAborted(options.signal)
    }
    if (deadlines.timeoutError) {
      throw deadlines.timeoutError
    }
    if (!responseHeadersReceived) {
      const retryable = isRetryableGrokOutboundFailure(error)
      throw new GrokResponsesError(
        "grok_network_error",
        "Responses request failed before response headers were received.",
        {
          failureClass: retryable ? "network_timeout" : "unknown",
          retryable,
          cause: error,
        },
      )
    }
    throw error
  } finally {
    deadlines.dispose()
    combined.dispose()
  }
}

function isRetryableGrokOutboundFailure(error: unknown): boolean {
  if (!(error instanceof CodevalancheOutboundHttpError)) return true
  return error.code === "dns_resolution_failed" ||
    error.code === "dns_timeout" ||
    error.code === "queue_full" ||
    error.code === "queue_timeout" ||
    error.code === "response_headers_timeout" ||
    error.code === "response_total_timeout" ||
    error.code === "transport_failed"
}

function assertGrokTextInvocation(options: TextModelInvocationOptions): CodevalancheModelSelection & { kind: "qualified" } {
  let provider: string
  try {
    provider = resolveTextModelProviderId(options.modelId)
  } catch {
    throw new GrokResponsesError("grok_model_mismatch", `Model "${options.modelId}" is not a qualified Grok model.`)
  }
  if (provider !== "grok") {
    throw new GrokResponsesError("grok_model_mismatch", `Model "${options.modelId}" does not belong to Grok.`)
  }

  const selection = classifyCodevalancheModelSelection(options.modelId)
  if (selection.kind !== "qualified" || selection.driverId !== "grok") {
    throw new GrokResponsesError("grok_model_mismatch", `Model "${options.modelId}" is not a qualified Grok model.`)
  }
  if (!isTextModelTextPrompt(options.prompt)) {
    if (isTextModelMultipartPrompt(options.prompt)) {
      throw new GrokResponsesError("grok_multipart_unsupported", "Grok chat-only accepts text prompts.")
    }
    throw new GrokResponsesError("grok_option_unsupported", "Grok chat-only accepts text prompts.")
  }
  if (options.responseFormat === "json" || options.jsonSchema !== undefined) {
    throw new GrokResponsesError("grok_json_schema_unsupported", "Grok chat-only does not expose structured output.")
  }
  if (options.reasoningEffort !== undefined) {
    throw new GrokResponsesError("grok_reasoning_unsupported", "Grok reasoning controls are not attested.")
  }
  if (options.onStructuredTextDelta !== undefined) {
    throw new GrokResponsesError("grok_option_unsupported", "Grok chat-only publishes plain text.")
  }
  // `temperature` is a documented POST /v1/responses parameter, so it is
  // forwarded verbatim rather than refused. Refusing it would make the route
  // unusable on Codevalanche's own agent-loop chat path, which always supplies one.
  if (options.temperature !== undefined && !Number.isFinite(options.temperature)) {
    throw new GrokResponsesError("grok_option_unsupported", "temperature must be a finite number.")
  }
  if (options.maxOutputTokens !== undefined && (
    !Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0
  )) {
    throw new GrokResponsesError("grok_option_unsupported", "maxOutputTokens must be a positive safe integer.")
  }
  return selection
}

function buildGrokResponsesRequestBody(options: TextModelInvocationOptions): GrokResponsesRequestBody {
  let promptText: string
  if (typeof options.prompt === "string") {
    promptText = options.prompt
  } else if (isTextModelTextPrompt(options.prompt)) {
    promptText = serializeTextModelPromptForProvider(options.prompt)
  } else {
    throw new GrokResponsesError("grok_multipart_unsupported", "Grok chat-only accepts text prompts.")
  }
  const body: GrokResponsesRequestBody = {
    model: stripProviderPrefix(options.modelId),
    input: [{
      role: "user",
      content: [{
        type: "input_text",
        text: promptText,
      }],
    }],
    ...(options.systemInstruction ? { instructions: options.systemInstruction } : {}),
    ...(typeof options.maxOutputTokens === "number"
      ? { max_output_tokens: options.maxOutputTokens }
      : {}),
    ...(typeof options.temperature === "number"
      ? { temperature: options.temperature }
      : {}),
    ...(options.onTextDelta ? { stream: true as const } : {}),
  }
  return body
}

async function readGrokResponsesStream(
  response: Response,
  options: TextModelInvocationOptions,
  selection: CodevalancheModelSelection & { kind: "qualified" },
  transport: {
    signal: AbortSignal
    onCompleteEvent: () => void
  },
): Promise<TextModelInvocationResult> {
  if (!response.body) {
    throw new GrokResponsesError("grok_response_invalid", "Responses stream did not include a readable body.")
  }

  let text = ""
  let terminal: GrokResponsesTerminal | null = null
  try {
    for await (const item of readSseStream(response.body, {
      signal: transport.signal,
      stopOnDone: false,
    })) {
      transport.onCompleteEvent()
      if (item.type === "done") continue
      const payload = parseGrokSseJson(item.data)
      const eventType = item.event || readStringField(payload, ["type"]) || ""
      if (eventType === "response.output_text.delta") {
        const delta = readStringField(payload, ["delta"])
        if (!delta) continue
        text += delta
        options.onTextDelta?.(delta)
        continue
      }
      if (eventType === "response.completed") {
        const responsePayload = readRecordField(payload, "response")
        terminal = responsePayload
        continue
      }
      if (eventType === "response.incomplete" || eventType === "response.failed" || eventType === "error") {
        throw new GrokResponsesError("grok_stream_incomplete", `Responses stream ended with ${eventType}.`)
      }
    }
    if (!terminal) {
      throw new GrokResponsesError("grok_stream_incomplete", "Responses stream ended before response.completed.")
    }
    return finalizeGrokResponsesResult({ terminal, streamedText: text, options, selection })
  } catch (error) {
    if (!text || isTextModelPartialOutputError(error)) throw error
    throw new TextModelPartialOutputError({
      partialText: text,
      usage: terminal ? extractGrokUsage(terminal, options) : null,
      aborted: options.signal?.aborted === true,
      cause: error,
    })
  }
}

function finalizeGrokResponsesResult(input: {
  terminal: GrokResponsesTerminal
  streamedText: string
  options: TextModelInvocationOptions
  selection: CodevalancheModelSelection & { kind: "qualified" }
}): TextModelInvocationResult {
  const terminalModel = readStringField(input.terminal, ["model"])
  const selectedModelId = input.selection.qualifiedId
  const selectedSuffix = input.selection.modelId
  const executedSuffix = terminalModel ? normalizeTerminalModel(terminalModel) : null
  if (executedSuffix !== null && executedSuffix !== selectedSuffix) {
    throw new GrokResponsesError(
      "grok_terminal_model_mismatch",
      `Terminal model "${terminalModel}" differs from selected model "${selectedModelId}".`,
    )
  }

  const text = input.streamedText || extractGrokResponseText(input.terminal)
  if (!text.trim()) {
    throw new GrokResponsesError("grok_response_invalid", "Responses terminal payload did not include text output.")
  }
  return {
    text,
    usage: extractGrokUsage(input.terminal, input.options),
    diagnostics: {
      selectedModelId,
      executedModelId: executedSuffix === null ? null : `grok:${executedSuffix}`,
      executedReasoningEffort: null,
      executionBoundary: "codevalanche_text_model_no_tools",
    },
  }
}

function extractGrokUsage(
  terminal: GrokResponsesTerminal,
  options: TextModelInvocationOptions,
): TextModelUsage {
  // Token counts come from the capability SPI's parser, not from a
  // Grok-private reader. An unparseable or usage-less payload yields
  // "absent", which stays UNKNOWN below instead of collapsing to zero. This
  // one door call covers the buffered body, the streaming terminal AND the
  // partial-output envelope — every caller funnels through this extractor.
  const parsed = parseCodevalancheProviderReportedUsage("grok", {
    modelId: options.modelId,
    payload: terminal,
  })
  const reported: CodevalancheProviderReportedUsage | null =
    parsed.status === "reported" ? parsed.usage : null
  return buildTextModelUsage({
    provider: "grok",
    modelId: options.modelId,
    // Response identity is not usage: it survives a payload that reported no
    // token at all, which is exactly when the parser returns "absent".
    providerRequestId: reported?.providerRequestId ?? readStringField(terminal, ["id", "response_id"]),
    inputTokens: reported?.inputTokens ?? null,
    outputTokens: reported?.outputTokens ?? null,
    totalTokens: reported?.totalTokens ?? null,
    // The documented nested breakdowns (`input_tokens_details.cached_tokens`,
    // `output_tokens_details.reasoning_tokens`) arrive through the same door;
    // an absent breakdown stays UNKNOWN (null), never zero.
    cacheReadInputTokens: reported?.cacheReadInputTokens ?? null,
    reasoningOutputTokens: reported?.reasoningOutputTokens ?? null,
  })
}

function extractGrokResponseText(terminal: GrokResponsesTerminal): string {
  const outputText = readStringField(terminal, ["output_text"])
  if (outputText) return outputText
  const output = Array.isArray(terminal.output) ? terminal.output : []
  return output
    .flatMap((item) => isRecord(item) && Array.isArray(item.content) ? item.content : [])
    .map((item) => isRecord(item) && item.type === "output_text"
      ? readStringField(item, ["text"]) ?? ""
      : "")
    .join("")
}

function normalizeTerminalModel(model: string): string {
  return stripProviderPrefix(model)
}

async function readJsonResponse(response: Response): Promise<GrokResponsesTerminal> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new GrokResponsesError("grok_response_invalid", "Responses endpoint returned malformed JSON.")
  }
  if (!isRecord(payload)) {
    throw new GrokResponsesError("grok_response_invalid", "Responses endpoint returned an invalid payload.")
  }
  return payload
}

function parseGrokSseJson(data: string): GrokResponsesTerminal {
  try {
    const payload = JSON.parse(data) as unknown
    if (!isRecord(payload)) throw new Error("not an object")
    return payload
  } catch {
    throw new GrokResponsesError("grok_response_invalid", "Responses stream returned malformed JSON.")
  }
}

function readRecordField(source: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = source[key]
  return isRecord(value) ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function createGrokHttpError(response: Response): GrokResponsesError {
  const status = response.status
  const classification = status === 401 || status === 403
    ? { failureClass: "auth" as const, retryable: false }
    : status === 429
      ? { failureClass: "rate_limit" as const, retryable: true }
      : status >= 500 && status <= 599
        ? { failureClass: "provider_5xx" as const, retryable: true }
        : { failureClass: "unknown" as const, retryable: false }
  const retryAfterMs = classification.retryable
    ? parseGrokRetryAfterMs(response.headers.get("Retry-After"))
    : null
  return new GrokResponsesError(
    "grok_http_error",
    `Responses request failed with status ${status}.`,
    {
      status,
      failureClass: classification.failureClass,
      retryable: classification.retryable,
      retryAfterMs,
    },
  )
}

function parseGrokRetryAfterMs(value: string | null): number | null {
  const normalized = value?.trim()
  if (!normalized) return null

  let delayMs: number
  if (/^\d+$/.test(normalized)) {
    delayMs = Number(normalized) * 1_000
  } else {
    const retryAt = Date.parse(normalized)
    if (!Number.isFinite(retryAt)) return null
    delayMs = retryAt - Date.now()
  }
  if (!Number.isFinite(delayMs)) return MAX_GROK_RETRY_AFTER_MS
  return Math.min(MAX_GROK_RETRY_AFTER_MS, Math.max(0, Math.ceil(delayMs)))
}

function createGrokResponsesDeadlines(): {
  signal: AbortSignal
  readonly timeoutError: GrokResponsesError | null
  armPhase: (phase: Exclude<GrokResponsesTimeoutPhase, "total">) => void
  clearPhase: () => void
  dispose: () => void
} {
  const controller = new AbortController()
  let timeoutError: GrokResponsesError | null = null
  let phaseTimer: ReturnType<typeof setTimeout> | null = null

  const clearPhase = () => {
    if (phaseTimer === null) return
    clearTimeout(phaseTimer)
    phaseTimer = null
  }
  const abortForTimeout = (phase: GrokResponsesTimeoutPhase) => {
    if (controller.signal.aborted) return
    clearPhase()
    timeoutError = new GrokResponsesError(
      "grok_timeout",
      `Responses ${formatGrokTimeoutPhase(phase)} deadline exceeded.`,
      {
        failureClass: "network_timeout",
        retryable: true,
        timeoutPhase: phase,
      },
    )
    controller.abort(timeoutError)
  }
  const totalTimer = setTimeout(
    () => abortForTimeout("total"),
    GROK_RESPONSES_TOTAL_TIMEOUT_MS,
  )

  return {
    signal: controller.signal,
    get timeoutError() {
      return timeoutError
    },
    armPhase(phase) {
      clearPhase()
      if (controller.signal.aborted) return
      phaseTimer = setTimeout(
        () => abortForTimeout(phase),
        DEFAULT_GROK_RESPONSES_TIMEOUT_MS,
      )
    },
    clearPhase,
    dispose() {
      clearPhase()
      clearTimeout(totalTimer)
    },
  }
}

function formatGrokTimeoutPhase(phase: GrokResponsesTimeoutPhase): string {
  switch (phase) {
    case "response_headers": return "response headers"
    case "json_body": return "JSON body"
    case "sse_idle": return "SSE first-event/idle"
    case "total": return "total invocation"
  }
}

function combineAbortSignals(
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(source.reason)
  }
  const onCallerAbort = () => abortFrom(callerSignal!)
  const onTimeoutAbort = () => abortFrom(timeoutSignal)
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
  timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true })
  if (callerSignal?.aborted) abortFrom(callerSignal)
  if (timeoutSignal.aborted) abortFrom(timeoutSignal)
  return {
    signal: controller.signal,
    dispose() {
      callerSignal?.removeEventListener("abort", onCallerAbort)
      timeoutSignal.removeEventListener("abort", onTimeoutAbort)
    },
  }
}
