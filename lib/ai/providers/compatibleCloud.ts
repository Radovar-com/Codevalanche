import type { Provider } from "./Provider.ts"
import type { TextModelInvocationOptions, TextModelInvocationResult, TextModelUsage } from "../textModelTypes.ts"
import { isTextModelMessageArray } from "../textModelMessages.ts"
import { throwIfAborted } from "../abort.ts"
import { isTextModelPartialOutputError, TextModelPartialOutputError } from "../textModelPartialOutputError.ts"
import { classifyCodevalancheModelSelection } from "../codevalancheProviderContracts.ts"
import { normalizeCodevalancheCompatibleCloudBaseUrl } from "../codevalancheCompatibleCloudEndpointPolicy.ts"
import { createCodevalancheOutboundFetch, type CodevalancheOutboundFetchInit } from "../../runtime/codevalancheOutboundHttpClient.ts"
import { assertCodevalancheConnectionRunCredentialsCurrent, readCodevalancheConnectionRunCredential, readCodevalancheConnectionRunConfiguration } from "../../desktop/codevalancheConnectionsRunCredentials.ts"
import { runTextModelWithConnectionCredentials } from "./connectionHttpCredentials.ts"
import { readOpenAiChatCompletionsStream } from "./openAiStreaming.ts"
import { CodevalancheCompatibleCloudRunConfigSchema } from "../codevalancheConnectionsContracts.ts"
import { CodevalancheSecretTextStream } from "../../agent/codevalancheSecretLikeTextStream.ts"
import { redactSecretLikePlainText, redactSecretLikeStructure } from "../../agent/codevalancheSecretLikeRedaction.ts"

const family = "openai-compatible-cloud" as const
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
function fail(reason: string): never { throw new Error("compatible_cloud_" + reason) }
const token = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
const remoteFetch = createCodevalancheOutboundFetch("remote_api")
type Dependencies = { outboundFetch?: (url: string, init: CodevalancheOutboundFetchInit) => Promise<Response> }
function usage(value: unknown, options: TextModelInvocationOptions): TextModelUsage {
  const row = object(value), counts = object(row.usage), inputTokens = token(counts.prompt_tokens), outputTokens = token(counts.completion_tokens), totalTokens = token(counts.total_tokens)
  return { provider: family, modelId: options.modelId, providerRequestId: typeof row.id === "string" ? row.id : null,
    inputTokens, outputTokens, totalTokens, cacheReadInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null,
    source: inputTokens !== null || outputTokens !== null || totalTokens !== null ? "provider" : "unavailable" }
}
function request(options: TextModelInvocationOptions) {
  const selected = classifyCodevalancheModelSelection(options.modelId)
  if (selected.kind !== "qualified" || selected.driverId !== family || !selected.modelId || /^(?:auto|default)$/iu.test(selected.modelId)
    || selected.modelId.length > 512 || selected.modelId !== selected.modelId.trim()
    || Array.from(selected.modelId).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    || !options.connectionId?.startsWith("cvconn_")) fail("selection_required")
  if (options.responseFormat && options.responseFormat !== "text" || options.jsonSchema) fail("structured_output_unsupported")
  if (options.reasoningEffort !== undefined || options.temperature !== undefined || options.maxOutputTokens !== undefined) fail("option_unsupported")
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = []
  if (options.systemInstruction) messages.push({ role: "system", content: options.systemInstruction })
  if (typeof options.prompt === "string" && options.prompt.trim()) messages.push({ role: "user", content: options.prompt })
  else if (isTextModelMessageArray(options.prompt) && options.prompt.length) {
    for (const message of options.prompt) {
      if (message.role === "tool" || !message.content.trim()) fail("text_input_required")
      messages.push({ role: message.role, content: message.content })
    }
  } else fail("text_input_required")
  return { model: selected.modelId, messages, ...(options.onTextDelta ? { stream: true, stream_options: { include_usage: true } } : {}) }
}

/** One explicit text dialect. No generic retry, JSON/tool fallback, native harness or ambient credential route. */
export function createCodevalancheCompatibleCloudProvider(dependencies: Dependencies = {}): Provider {
  const invokeText = async (options: TextModelInvocationOptions): Promise<TextModelInvocationResult> => {
    throwIfAborted(options.signal) // Pre-aborted work is refused as an abort before any selection or credential read.
    const body = request(options)
    return runTextModelWithConnectionCredentials(family, options, async signal => {
      const parsedConfig = CodevalancheCompatibleCloudRunConfigSchema.safeParse(readCodevalancheConnectionRunConfiguration())
      if (!parsedConfig.success) fail("configuration_required")
      const config = parsedConfig.data
      const base = normalizeCodevalancheCompatibleCloudBaseUrl(config.baseUrl), key = readCodevalancheConnectionRunCredential(family)
      if (!key) fail("credential_required")
      const current = () => { if (signal?.aborted) fail("cancelled"); assertCodevalancheConnectionRunCredentialsCurrent() }
      let answer = "", finished = false, modelObserved = false
      const redaction = { knownSecrets: [key], policy: "provider" as const }
      const source = { get length() { return answer.length }, read: (start: number, end: number) => answer.slice(start, end), origin: (start: number, end: number): [number, number] => [start, end] }
      const textBoundary = new CodevalancheSecretTextStream(source, [key])
      const project = <T>(value: T) => redactSecretLikeStructure(value, redaction)
      const publish = (text: string) => { if (text) { current(); options.onTextDelta?.(text) } }
      const selected = (reported: unknown) => { if (reported !== body.model) fail("model_mismatch"); modelObserved = true }
      const inspect = (payload: unknown) => {
        const row = object(payload)
        if (row.model !== undefined) selected(row.model)
        if (row.choices !== undefined && !Array.isArray(row.choices)) fail("response_invalid")
        const choices = (row.choices ?? []) as unknown[]
        if (choices.length > 1) fail("response_invalid")
        for (const value of choices) {
          const choice = object(value), message = object(choice.message), delta = object(choice.delta)
          if (!modelObserved && (message.content || delta.content)) fail("model_mismatch")
          if (choice.index !== undefined && choice.index !== 0 || message.tool_calls || message.function_call || delta.tool_calls || delta.function_call) fail("tools_unsupported")
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (choice.finish_reason !== "stop") fail("turn_incomplete")
            finished = true
          }
        }
      }
      try {
        current()
        const response = await (dependencies.outboundFetch ?? remoteFetch)(base + "/chat/completions", {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal,
          redirect: "error", beforeDispatch: current,
        })
        current()
        if (!response.ok) { await response.body?.cancel().catch(() => undefined); fail("http_failed") }
        if (options.onTextDelta) {
          if (!response.headers.get("content-type")?.startsWith("text/event-stream")) fail("response_invalid")
          const result = await readOpenAiChatCompletionsStream(response, { ...options, signal, onTextDelta: text => {
            current(); const start = answer.length; answer += text; publish(textBoundary.push(start, text))
          } }, usage, selected, undefined, inspect)
          current(); if (!finished || !result.text) fail("turn_incomplete")
          publish(textBoundary.finish()); return project(result)
        }
        const payload: unknown = await response.json(); current(); const row = object(payload)
        selected(row.model); inspect(payload)
        const choice = object(Array.isArray(row.choices) ? row.choices[0] : undefined), text = object(choice.message).content
        if (!finished || typeof text !== "string" || !text) fail("response_invalid")
        return project({ text, usage: usage(payload, options) })
      } catch (error) {
        if (!signal?.aborted) publish(textBoundary.finish())
        if (isTextModelPartialOutputError(error)) throw new TextModelPartialOutputError({ partialText: redactSecretLikePlainText(error.partialText, redaction), usage: project(error.usage), aborted: error.aborted })
        if (answer) throw new TextModelPartialOutputError({ partialText: redactSecretLikePlainText(answer, redaction), usage: null, aborted: signal?.aborted === true })
        if (error instanceof Error && /^compatible_cloud_[a-z_]+$/u.test(error.message)) throw error
        fail(signal?.aborted ? "cancelled" : "request_failed")
      } finally { textBoundary.release() }
    }, { bindLeaseAbortSignal: true })
  }
  return { id: family, invokeText,
    invokeJsonSchema: async () => fail("structured_output_unsupported"), invokeToolCalling: async () => fail("tools_unsupported"),
    // The same local estimate every provider without a native counter answers with; it never contacts the endpoint.
    countTokens: async (text: string) => Math.max(1, Math.ceil(text.length / 4)) }
}

export const compatibleCloudProvider = createCodevalancheCompatibleCloudProvider()
