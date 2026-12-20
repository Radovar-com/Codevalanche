import { summarizeProviderErrorBody } from "../../observability/secretValueRedaction.ts"
import { assertCodevalancheConnectionRunCredentialsCurrent, readCodevalancheConnectionRunCredential } from "../../desktop/codevalancheConnectionsRunCredentials.ts"
import { runTextModelWithConnectionCredentials } from "./connectionHttpCredentials.ts"
import { createLogger } from "../../observability/logger.ts"
import { isAbortError, throwIfAborted } from "../abort.ts"
import type { JsonSchemaSpec } from "../jsonSchema.ts"
import {
  isTextModelPartialOutputError,
  TextModelPartialOutputError,
} from "../textModelPartialOutputError.ts"
import { assertTextModelInvocationSelection } from "../textModelInvocationValidation.ts"
import { resolveTextModelOutputDeltaObserver } from "../textModelOutputDeltaObserver.ts"
import { stripProviderPrefix } from "../textModelProviderIds.ts"
import {
  readTextModelProviderJsonResponse,
  requireTextModelProviderResponseText,
  wrapTextModelProviderResponseParseError,
} from "../textModelProviderError.ts"
import { invokeAnthropic } from "./anthropicRuntime.ts"
import {
  readTokenCount,
} from "../textModelUsage.ts"
import {
  buildOpenAiChatMessages,
  formatTextModelMessageForProvider,
  isTextModelMessageArray,
  isTextModelMultipartPrompt,
  isTextModelTextPrompt,
  serializeTextModelPromptForProvider,
} from "../textModelMessages.ts"
import type {
  TextModelInputPart,
  TextModelInvocationOptions,
  TextModelReasoningEffort,
  TextModelUsage,
} from "../textModels.ts"
import { toGeminiResponseJsonSchema } from "./geminiSchema.ts"
import { resolveGeminiThinkingConfig } from "./geminiThinking.ts"
import {
  extractGeminiUsage,
  readGeminiText,
  updateGeminiUsageSnapshot,
} from "./geminiUsage.ts"
import {
  extractOpenAiResponsesText,
  extractOpenAiUsage,
  readOpenAiChatCompletionsStream,
  readOpenAiResponsesStream,
} from "./openAiStreaming.ts"

export { resolveGeminiThinkingConfig } from "./geminiThinking.ts"
import { toOpenAiResponseJsonSchema } from "./openAiSchema.ts"
import type { AnthropicRuntimeDependencies } from "./anthropicRuntime.ts"

type OpenAiRequestBody = {
  model: string
  response_format?:
    | { type: "json_schema"; json_schema: { name: string; schema: Record<string, unknown>; strict: boolean } }
  temperature?: number
  max_completion_tokens?: number
  stream?: true
  stream_options?: { include_usage: true }
  messages: Array<{ role: "system" | "user"; content: string }>
}

type OpenAiResponsesRequestBody = {
  model: string
  instructions?: string
  input: Array<{
    role: "user"
    content: Array<
      | { type: "input_text"; text: string }
      | { type: "input_image"; image_url: string; detail?: "low" | "high" | "auto" }
      | { type: "input_file"; file_data: string; filename?: string }
    >
  }>
  text?: {
    format:
      | { type: "json_schema"; name: string; schema: Record<string, unknown>; strict: boolean }
      | { type: "text" }
  }
  reasoning?: {
    effort: "low" | "medium" | "high" | "xhigh"
  }
  temperature?: number
  max_output_tokens?: number
  stream?: true
}

type OpenAiReasoningEffort = NonNullable<OpenAiResponsesRequestBody["reasoning"]>["effort"]

const TEXT_LIKE_DOCUMENT_MIME_TYPES = new Set([
  "application/markdown",
  "application/svg+xml",
  "image/svg+xml",
  "text/markdown",
  "text/plain",
  "text/x-markdown",
])

// Exact legacy OpenAI form for a temperature rejection carrying no `param`
// field. Anchored to the start so an unrelated `unsupported_value` error whose
// message merely mentions temperature never authorizes a second paid request.
const LEGACY_UNSUPPORTED_TEMPERATURE_MESSAGE_RE = /^Unsupported value: 'temperature'/
const UNSUPPORTED_VALUE_ERROR_CODE = "unsupported_value"
const nativeTextModelLogger = createLogger("ai.providerRuntime")

type GeminiTextClient = {
  models: {
    generateContent(input: Record<string, unknown>): Promise<unknown>
    generateContentStream(input: Record<string, unknown>): Promise<AsyncIterable<unknown>>
  }
}

export async function invokeGeminiNativeTextModel(options: TextModelInvocationOptions) {
  assertTextModelInvocationSelection(options, "gemini")
  return runTextModelWithConnectionCredentials("gemini", options, async (signal) => invokeGeminiTextModelWithClient(
    { ...options, signal }, await buildGeminiClient() as unknown as GeminiTextClient,
  ), { bindLeaseAbortSignal: true })
}

export async function invokeGeminiTextModelWithClient(
  options: TextModelInvocationOptions,
  ai: GeminiTextClient,
) {
  throwIfAborted(options.signal)
  assertTextModelInvocationSelection(options, "gemini")
  const thinkingConfig = resolveGeminiThinkingConfig(options.modelId, options.reasoningEffort)
  const structuredOutputConfig = buildGeminiStructuredOutputConfig(options)
  const request = {
    model: stripProviderPrefix(options.modelId),
    contents: buildGeminiContents(options.prompt),
    config: {
      // The installed SDK awaits preparation before reading this property.
      // Re-check there too: registering an abort listener after revocation
      // must not turn an already revoked request into a new dispatch.
      get abortSignal() {
        assertCodevalancheConnectionRunCredentialsCurrent()
        throwIfAborted(options.signal)
        return options.signal
      },
      systemInstruction: buildGeminiSystemInstruction(options),
      responseMimeType: options.responseFormat === "json" ? "application/json" : "text/plain",
      ...structuredOutputConfig,
      ...(thinkingConfig ? { thinkingConfig } : {}),
      temperature: options.temperature ?? 0.1,
      maxOutputTokens: options.maxOutputTokens,
    },
  }

  const onOutputDelta = resolveNativeOutputDeltaObserver(options)
  if (onOutputDelta) {
    let text = ""
    const latestUsageResult: Record<string, unknown> = {}
    try {
      assertCodevalancheConnectionRunCredentialsCurrent()
      const stream = await ai.models.generateContentStream(request)
      for await (const chunk of stream) {
        throwIfAborted(options.signal)
        updateGeminiUsageSnapshot(latestUsageResult, chunk)
        const delta = readGeminiText(chunk)
        if (!delta) continue
        text += delta
        onOutputDelta(delta)
        throwIfAborted(options.signal)
      }
      throwIfAborted(options.signal)
    } catch (error) {
      if (!text) {
        throw wrapTextModelProviderResponseParseError("gemini", error)
      }
      throwAfterPartialText({
        error,
        partialText: text,
        usage: extractGeminiUsage(latestUsageResult, options),
        signal: options.signal,
      })
    }
    return {
      text: requireTextModelProviderResponseText("gemini", text),
      usage: extractGeminiUsage(latestUsageResult, options),
    }
  }

  let result: unknown
  try {
    assertCodevalancheConnectionRunCredentialsCurrent()
    result = await ai.models.generateContent(request)
    throwIfAborted(options.signal)
  } catch (error) {
    throw wrapTextModelProviderResponseParseError("gemini", error)
  }
  const text = requireTextModelProviderResponseText("gemini", readGeminiText(result))

  return {
    text,
    usage: extractGeminiUsage(result, options),
  }
}

export function buildGeminiResponseSchema(options: Pick<TextModelInvocationOptions, "jsonSchema" | "responseFormat">) {
  const config = buildGeminiStructuredOutputConfig(options)
  return "responseJsonSchema" in config ? config.responseJsonSchema : undefined
}

export function buildGeminiStructuredOutputConfig(
  options: Pick<TextModelInvocationOptions, "jsonSchema" | "responseFormat">,
) {
  if (options.responseFormat !== "json" || !options.jsonSchema) {
    return {}
  }
  return {
    responseJsonSchema: toGeminiResponseJsonSchema(options.jsonSchema.schema),
  }
}

export async function invokeOpenAiNativeTextModel(options: TextModelInvocationOptions) {
  assertTextModelInvocationSelection(options, "openai")
  return runTextModelWithConnectionCredentials("openai", options, (signal) => invokeOpenAiNativeTextModelInConnection({ ...options, signal }))
}

async function invokeOpenAiNativeTextModelInConnection(options: TextModelInvocationOptions) {
  if (isTextModelMultipartPrompt(options.prompt) || options.reasoningEffort) {
    return invokeOpenAIResponses(options)
  }

  const apiKey = readCodevalancheConnectionRunCredential("openai")
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is missing.")
  }

  const sendRequest = async (includeTemperature: boolean) => {
    throwIfAborted(options.signal)
    assertCodevalancheConnectionRunCredentialsCurrent()
    return fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      signal: options.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(buildOpenAiRequestBody(options, includeTemperature)),
    })
  }

  let response = await sendRequest(true)
  let cachedErrorText: string | null = null

  if (!response.ok && response.status === 400) {
    const peeked = await peekErrorBody(response)
    if (isUnsupportedTemperatureError(peeked)) {
      nativeTextModelLogger.warn(
        {
          provider: "openai",
          modelId: options.modelId,
          statusCode: response.status,
        },
        "OpenAI rejected temperature; retrying without temperature.",
      )
      response = await sendRequest(false)
      cachedErrorText = null
    } else {
      cachedErrorText = peeked.raw
    }
  }

  if (!response.ok) {
    const errorText = cachedErrorText ?? (await response.text())
    throw new Error(`OpenAI request failed with status ${response.status}: ${summarizeProviderErrorBody(errorText)}`)
  }

  if (shouldStreamNativeText(options)) {
    const result = await readOpenAiChatCompletionsStream(response, options)
    return {
      ...result,
      text: requireTextModelProviderResponseText("openai", result.text),
    }
  }

  const payload = (await readTextModelProviderJsonResponse("openai", response)) as {
    id?: string
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      total_tokens?: number
      input_tokens?: number
      output_tokens?: number
    }
  }

  return {
    text: requireTextModelProviderResponseText("openai", extractOpenAiText(payload)),
    usage: extractOpenAiUsage(payload, options),
  }
}

export async function invokeAnthropicNativeTextModel(
  options: TextModelInvocationOptions,
  dependencies: AnthropicRuntimeDependencies = {},
) {
  assertTextModelInvocationSelection(options, "anthropic")
  return invokeAnthropic(options, undefined, undefined, dependencies)
}

async function buildGeminiClient() {
  const { GoogleGenAI } = await import("@google/genai")
  const apiKey = readCodevalancheConnectionRunCredential("gemini")
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing.")
  }
  return new GoogleGenAI({ apiKey })
}

async function invokeOpenAIResponses(options: TextModelInvocationOptions) {
  const apiKey = readCodevalancheConnectionRunCredential("openai")
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is missing.")
  }

  const sendRequest = async (includeTemperature: boolean) => {
    throwIfAborted(options.signal)
    assertCodevalancheConnectionRunCredentialsCurrent()
    return fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      signal: options.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(buildOpenAiResponsesRequestBody(options, includeTemperature)),
    })
  }

  let response = await sendRequest(true)
  let cachedErrorText: string | null = null

  if (!response.ok && response.status === 400) {
    const peeked = await peekErrorBody(response)
    if (isUnsupportedTemperatureError(peeked)) {
      nativeTextModelLogger.warn(
        {
          provider: "openai",
          modelId: options.modelId,
          statusCode: response.status,
          endpoint: "responses",
        },
        "OpenAI Responses rejected temperature; retrying without temperature.",
      )
      response = await sendRequest(false)
      cachedErrorText = null
    } else {
      cachedErrorText = peeked.raw
    }
  }

  if (!response.ok) {
    const errorText = cachedErrorText ?? (await response.text())
    throw new Error(`OpenAI Responses request failed with status ${response.status}: ${summarizeProviderErrorBody(errorText)}`)
  }

  if (shouldStreamNativeText(options)) {
    const result = await readOpenAiResponsesStream(response, options)
    return {
      ...result,
      text: requireTextModelProviderResponseText("openai", result.text),
    }
  }

  const payload = (await readTextModelProviderJsonResponse("openai", response)) as {
    id?: string
    output_text?: string
    output?: Array<{
      content?: Array<{ type?: string; text?: string }>
    }>
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      total_tokens?: number
      input_tokens?: number
      output_tokens?: number
    }
  }

  return {
    text: requireTextModelProviderResponseText("openai", extractOpenAiResponsesText(payload)),
    usage: extractOpenAiUsage(payload, options),
  }
}

function resolveJsonSchemaForModel(
  options: TextModelInvocationOptions,
): JsonSchemaSpec {
  if (options.jsonSchema) {
    return options.jsonSchema
  }
  return {
    name: "json_response",
    strict: false,
    schema: {
      type: "object",
      additionalProperties: true,
    },
  }
}

function resolveOpenAiJsonSchemaForModel(options: TextModelInvocationOptions): JsonSchemaSpec {
  const jsonSchema = resolveJsonSchemaForModel(options)
  return {
    ...jsonSchema,
    schema: toOpenAiResponseJsonSchema(jsonSchema.schema),
  }
}

function buildOpenAiRequestBody(
  options: TextModelInvocationOptions,
  includeTemperature: boolean,
): OpenAiRequestBody {
  if (!isTextModelTextPrompt(options.prompt)) {
    throw new Error("OpenAI chat completions adapter only accepts text prompts.")
  }
  const body: OpenAiRequestBody = {
    model: stripProviderPrefix(options.modelId),
    messages: buildOpenAiChatMessages({ systemInstruction: options.systemInstruction, prompt: options.prompt }),
  }
  if (options.responseFormat === "json") {
    const jsonSchema = resolveOpenAiJsonSchemaForModel(options)
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: jsonSchema.name,
        schema: jsonSchema.schema,
        strict: jsonSchema.strict ?? false,
      },
    }
  }
  if (includeTemperature) {
    body.temperature = options.temperature ?? 0.1
  }
  if (typeof options.maxOutputTokens === "number") {
    body.max_completion_tokens = options.maxOutputTokens
  }
  if (shouldStreamNativeText(options)) {
    body.stream = true
    body.stream_options = { include_usage: true }
  }
  return body
}

function buildOpenAiResponsesRequestBody(
  options: TextModelInvocationOptions,
  includeTemperature: boolean,
): OpenAiResponsesRequestBody {
  const body: OpenAiResponsesRequestBody = {
    model: stripProviderPrefix(options.modelId),
    instructions: options.systemInstruction,
    input: [
      {
        role: "user",
        content: buildOpenAiResponsesContent(options.prompt),
      },
    ],
  }
  if (options.responseFormat === "json") {
    const jsonSchema = resolveOpenAiJsonSchemaForModel(options)
    body.text = {
      format: {
        type: "json_schema",
        name: jsonSchema.name,
        schema: jsonSchema.schema,
        strict: jsonSchema.strict ?? false,
      },
    }
  } else if (options.responseFormat === "text") {
    body.text = { format: { type: "text" } }
  }
  const reasoningEffort = resolveOpenAiReasoningEffort(options.reasoningEffort)
  if (reasoningEffort) {
    body.reasoning = { effort: reasoningEffort }
  }
  if (includeTemperature) {
    body.temperature = options.temperature ?? 0.1
  }
  if (typeof options.maxOutputTokens === "number") {
    body.max_output_tokens = options.maxOutputTokens
  }
  if (shouldStreamNativeText(options)) {
    body.stream = true
  }
  return body
}

function shouldStreamNativeText(options: TextModelInvocationOptions): boolean {
  return Boolean(resolveNativeOutputDeltaObserver(options))
}

function resolveNativeOutputDeltaObserver(options: TextModelInvocationOptions) {
  // The shared rule, so the local seam and the native remote seam cannot drift
  // apart again. See lib/ai/textModelOutputDeltaObserver.ts.
  return resolveTextModelOutputDeltaObserver(options)
}

function throwAfterPartialText(input: {
  error: unknown
  partialText: string
  usage: TextModelUsage | null
  signal?: AbortSignal
}): never {
  if (!input.partialText || isTextModelPartialOutputError(input.error)) {
    throw input.error
  }
  throw new TextModelPartialOutputError({
    partialText: input.partialText,
    usage: input.usage,
    aborted: isAbortError(input.error) || input.signal?.aborted === true,
    cause: input.error,
  })
}

function resolveOpenAiReasoningEffort(
  effort: TextModelReasoningEffort | undefined,
): OpenAiReasoningEffort | undefined {
  if (!effort) return undefined
  if (effort === "extra_high") return "xhigh"
  if (effort === "max" || effort === "ultra") {
    throw new Error(`openai_reasoning_effort_unsupported:${effort}`)
  }
  return effort
}

export async function countGeminiTokens(text: string, modelId: string): Promise<number> {
  try {
    return await runTextModelWithConnectionCredentials("gemini", {}, async (signal) => {
      const ai = await buildGeminiClient()
      assertCodevalancheConnectionRunCredentialsCurrent()
      const result = await ai.models.countTokens({
        model: stripProviderPrefix(modelId),
        contents: text,
        config: { get abortSignal() {
          assertCodevalancheConnectionRunCredentialsCurrent()
          throwIfAborted(signal)
          return signal
        } },
      })
      return readTokenCount(isRecord(result) ? result : {}, ["totalTokens", "totalTokenCount"]) ??
        estimateApproxTokenCount(text)
    }, { bindLeaseAbortSignal: true })
  } catch {
    return estimateApproxTokenCount(text)
  }
}

async function peekErrorBody(
  response: Response,
): Promise<{ raw: string; parsed: unknown | null }> {
  const raw = await response.text()
  let parsed: unknown | null = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }
  return { raw, parsed }
}

function isUnsupportedTemperatureError(body: {
  raw: string
  parsed: unknown | null
}): boolean {
  const parsed = body.parsed as
    | { error?: { message?: string; param?: unknown; code?: string } }
    | null
  if (!parsed?.error) return false
  // Trustworthy structured signal: the provider names the rejected parameter.
  if (parsed.error.param === "temperature") {
    return true
  }
  // A structured signal naming ANY other parameter is authoritative for that
  // parameter — the message text cannot override it into a temperature retry.
  if (typeof parsed.error.param === "string" && parsed.error.param.length > 0) {
    return false
  }
  return (
    parsed.error.code === UNSUPPORTED_VALUE_ERROR_CODE &&
    typeof parsed.error.message === "string" &&
    LEGACY_UNSUPPORTED_TEMPERATURE_MESSAGE_RE.test(parsed.error.message)
  )
}

function extractOpenAiText(payload: {
  choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>
}) {
  const content = payload.choices?.[0]?.message?.content
  if (typeof content === "string") {
    return content
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .join("")
  }

  return ""
}

export function buildGeminiContents(prompt: TextModelInvocationOptions["prompt"]) {
  if (typeof prompt === "string") {
    return prompt
  }
  if (isTextModelMessageArray(prompt)) {
    const contents = prompt
      .filter((message) => message.role !== "system")
      .map((message) => ({
        role: "user" as const,
        parts: [{ text: formatTextModelMessageForProvider(message) || "Continue." }],
      }))

    return contents.length > 0 ? contents : [{
      role: "user",
      parts: [{ text: "Continue." }],
    }]
  }

  return [
    {
      role: "user",
      parts: prompt.map((part) => {
        if (part.type === "text") {
          return { text: part.text }
        }
        if (part.type === "document" && isTextLikeDocumentMimeType(part.mimeType)) {
          return { text: buildTextLikeDocumentPartText(part) }
        }
        return {
          inlineData: {
            mimeType: part.mimeType,
            data: normalizeBase64ForProvider(part.data),
          },
        }
      }),
    },
  ]
}

export function buildGeminiSystemInstruction(options: TextModelInvocationOptions) {
  const instructions = [
    options.systemInstruction,
    ...(isTextModelMessageArray(options.prompt)
      ? options.prompt
        .filter((message) => message.role === "system")
        .map((message) => message.content)
      : []),
  ].filter((item): item is string => Boolean(item?.trim()))

  return instructions.length > 0 ? instructions.join("\n\n") : undefined
}

/**
 * Exported (2026-08-06) so the catalog-sourced vision pin
 * (`tests/codevalanche-desktop-vision-capability-truth.test.mts`) can hand a real
 * image part to OpenAI's PRODUCTION request builder and assert the bytes reach
 * the emitted body. It was module-private, which is why the vision census could
 * cite this path but not execute it.
 */
export function buildOpenAiResponsesContent(prompt: TextModelInvocationOptions["prompt"]) {
  if (typeof prompt === "string" || isTextModelMessageArray(prompt)) {
    return [{
      type: "input_text" as const,
      text: serializeTextModelPromptForProvider(prompt),
    }]
  }

  return prompt.map((part) => {
    if (part.type === "text") {
      return {
        type: "input_text" as const,
        text: part.text,
      }
    }
    if (part.type === "image") {
      return {
        type: "input_image" as const,
        image_url: `data:${part.mimeType};base64,${normalizeBase64ForProvider(part.data)}`,
        detail: part.detail ?? "auto",
      }
    }
    if (isTextLikeDocumentMimeType(part.mimeType)) {
      return {
        type: "input_text" as const,
        text: buildTextLikeDocumentPartText(part),
      }
    }
    return {
      type: "input_file" as const,
      file_data: `data:${part.mimeType};base64,${normalizeBase64ForProvider(part.data)}`,
      filename: part.fileName,
    }
  })
}

function isTextLikeDocumentMimeType(mimeType: string) {
  return TEXT_LIKE_DOCUMENT_MIME_TYPES.has(mimeType.trim().toLowerCase())
}

function buildTextLikeDocumentPartText(
  part: Extract<TextModelInputPart, { type: "document" }>,
) {
  const decoded = Buffer.from(normalizeBase64ForProvider(part.data), "base64")
    .toString("utf8")
    .split(String.fromCharCode(0))
    .join("")
  return [
    `Attached document: ${part.fileName || "attachment"} (${part.mimeType})`,
    "",
    decoded,
  ].join("\n")
}

function normalizeBase64ForProvider(value: string) {
  const trimmed = value.trim()
  if (trimmed.startsWith("data:") && trimmed.includes(",")) {
    return trimmed.slice(trimmed.indexOf(",") + 1).replace(/\s+/g, "")
  }
  return trimmed.replace(/\s+/g, "")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function estimateApproxTokenCount(text: string) {
  return Math.max(1, Math.ceil(text.length / 4))
}
