import { isAbortError } from "../abort.ts"
import type { CodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityKernel.ts"
import { parseCodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityRegistry.ts"
import {
  isTextModelPartialOutputError,
  TextModelPartialOutputError,
} from "../textModelPartialOutputError.ts"
import {
  buildTextModelUsage,
  readStringField,
} from "../textModelUsage.ts"
import type {
  TextModelInvocationOptions,
  TextModelUsage,
} from "../textModels.ts"
import { readSseStream } from "./sseStream.ts"

type OpenAiUsagePayload = {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  input_tokens?: number
  output_tokens?: number
}

type OpenAiResponsesFinalPayload = {
  id?: string
  output_text?: string
  output?: Array<{ content?: Array<{ type?: string; text?: string }> }>
  usage?: OpenAiUsagePayload
}

/**
 * The terminal usage envelope an OpenAI-shaped chat-completions stream carries,
 * in the WIRE's own spelling. It is handed verbatim to the usage reader so a
 * family that owns its own parser sees the same bytes the buffered path sees.
 */
export type OpenAiChatCompletionsUsageEnvelope = {
  readonly id?: string
  readonly usage?: OpenAiUsagePayload
}

/**
 * How a caller turns that envelope into a ledger usage row.
 *
 * It exists because this reader is SHARED: OpenAI itself, and every
 * OpenAI-shaped third party. A third party whose family has migrated onto the
 * provider capability kernel must read its own counts through its own SPI
 * parser door — otherwise its streaming path silently keeps the generic
 * reading while its buffered path uses the door, which is exactly the split
 * that left Moonshot half-migrated after tranche 1. Supplying the reader here
 * (rather than post-processing the returned usage) is what puts the door on
 * the PARTIAL-output path too, where the raw envelope is otherwise unreachable.
 */
export type OpenAiChatCompletionsUsageReader = (
  payload: OpenAiChatCompletionsUsageEnvelope,
  options: TextModelInvocationOptions,
) => TextModelUsage

/**
 * How a caller decides whether the model that ANSWERED is the model it asked
 * for, on the streaming path.
 *
 * An OpenAI-shaped `chat.completion.chunk` carries `model` on every chunk (the
 * frozen vendor evidence in `tests/fixtures/moonshot-kimi-k25-chat-completions.mts`
 * spells it out for the Kimi dialect). This reader received that field and
 * discarded it, so a route whose buffered path refuses a substituted terminal
 * model had no way to refuse the same substitution on a stream. It is handed
 * out on its own channel — deliberately NOT folded into the usage envelope,
 * because identity is not usage and a usage reader must not be the thing that
 * refuses a turn.
 *
 * It is invoked with `undefined` when the stream named no model at all. That
 * is the honest reading of "the wire told us nothing", and a caller MUST treat
 * it as unverified rather than as a match.
 *
 * It runs at both terminal points — before the completed return AND before a
 * partial-output error is built — and additionally the moment a chunk first
 * names a model, so a substitution announced mid-stream is refused when it is
 * announced. A refusal it raises on the failure path deliberately outranks the
 * transport error that got there first: partial text from an unknown model is
 * not text Codevalanche may hand back as the selected model's answer.
 */
export type OpenAiChatCompletionsTerminalModelAssertion = (
  model: string | undefined,
) => void

/**
 * The default, and the reason the parameter is optional: it asserts nothing
 * and — this is the half that matters — CLAIMS nothing. A caller that supplies
 * no assertion has not been told the stream matched; it has been told nothing,
 * and must not report a verified identity on the strength of this default.
 * OpenAI's own route supplies no assertion and makes no such claim.
 */
const assertNoTerminalModel: OpenAiChatCompletionsTerminalModelAssertion = () => {}

/**
 * How a caller receives `reasoning_content`, on a channel of its own.
 *
 * Before this the reader dropped the field on the floor, so a caller looking at
 * an empty `text` could not tell "the model produced nothing" from "the model
 * produced only reasoning" — opposite claims about the same frame. The
 * local-engine path measured that exact confusion on gemma-4-12B (400
 * completion tokens, zero characters, and a published sentence saying the
 * provider returned an empty response) and answered it with a distinct typed
 * cause; a caller of THIS reader had nothing to base the same distinction on.
 *
 * It is an OBSERVER rather than a returned field, deliberately. OpenAI's own
 * route spreads this reader's result straight into its invocation result
 * (`nativeTextModels.ts`), so a new field here becomes a product-visible field
 * on every OpenAI turn — pinned, and caught, by
 * `tests/ai-provider-openai-streaming.test.mts`. An optional observer with a
 * no-op default leaves every existing caller's shape and behavior identical and
 * gives the reasoning only to a family that asked for it.
 *
 * What it is NOT: a text channel. Nothing handed here is added to `text` or
 * passed to the delta observer. Two shipped providers already pin that
 * reasoning never becomes the answer, and concatenating would put a model's
 * chain of thought in the user's answer bubble.
 */
export type OpenAiChatCompletionsReasoningObserver = (reasoning: string) => void

const observeNoReasoning: OpenAiChatCompletionsReasoningObserver = () => {}

export async function readOpenAiChatCompletionsStream(
  response: Response,
  options: TextModelInvocationOptions,
  readUsage: OpenAiChatCompletionsUsageReader = extractOpenAiUsage,
  assertTerminalModel: OpenAiChatCompletionsTerminalModelAssertion = assertNoTerminalModel,
  observeReasoning: OpenAiChatCompletionsReasoningObserver = observeNoReasoning,
  inspectPayload?: (payload: unknown) => void,
) {
  if (!response.body) {
    throw new Error("OpenAI streaming response did not include a readable body.")
  }
  let text = ""
  let providerRequestId: string | undefined
  let terminalModel: string | undefined
  let topLevelUsage: OpenAiUsagePayload | undefined
  let selectedChoiceUsage: OpenAiUsagePayload | undefined
  let completed = false

  try {
    for await (const item of readSseStream(response.body, { signal: options.signal })) {
      if (item.type === "done") {
        completed = true
        continue
      }
      const payload = parseProviderSseJson(item.data, "OpenAI") as {
        id?: string
        model?: string
        error?: { message?: string }
        choices?: Array<{
          delta?: {
            content?: string | Array<{ type?: string; text?: string }>
            reasoning_content?: unknown
          }
          message?: { reasoning_content?: unknown }
          usage?: OpenAiUsagePayload
        }>
        usage?: OpenAiUsagePayload
      }
      if (payload.error) {
        throw new Error(`OpenAI stream failed: ${payload.error.message || "unknown provider error"}`)
      }
      inspectPayload?.(payload)
      if (typeof payload.id === "string" && payload.id.trim()) providerRequestId = payload.id
      if (typeof payload.model === "string" && payload.model.trim() && payload.model !== terminalModel) {
        terminalModel = payload.model
        assertTerminalModel(terminalModel)
      }
      if (payload.usage) topLevelUsage = payload.usage
      if (payload.choices?.[0]?.usage) selectedChoiceUsage = payload.choices[0].usage
      for (const choice of payload.choices ?? []) {
        // Reported FIRST and separately, so a frame that carries reasoning and
        // no content still reaches the reasoning channel instead of being
        // skipped by the `continue` below.
        const reasoning = readOpenAiStreamReasoning(choice)
        if (reasoning) observeReasoning(reasoning)
        const delta = extractOpenAiStreamContent(choice.delta?.content)
        if (!delta) continue
        text += delta
        resolveOpenAiOutputDeltaObserver(options)?.(delta)
      }
    }

    if (!completed) {
      throw new Error("OpenAI stream ended before the [DONE] terminal event.")
    }
  } catch (error) {
    // Identity is checked BEFORE the partial output is packaged: a stream that
    // named a model the caller did not select is a substitution, and its text
    // must not reach the caller wearing the selected model's label. A refusal
    // raised here replaces the error that landed us in this catch.
    assertTerminalModel(terminalModel)
    throwAfterPartialText({
      error,
      partialText: text,
      usage: readUsage({
        id: providerRequestId,
        usage: topLevelUsage ?? selectedChoiceUsage,
      }, options),
      signal: options.signal,
    })
  }
  assertTerminalModel(terminalModel)
  return {
    text,
    usage: readUsage({
      id: providerRequestId,
      usage: topLevelUsage ?? selectedChoiceUsage,
    }, options),
  }
}

/**
 * `reasoning_content` as the OpenAI-compatible dialect spells it, read off the
 * streaming delta and — for speakers that repeat it on a non-delta frame — off
 * `message`. Same two locations, same precedence, as the local-engine reader.
 *
 * Non-string values are dropped rather than stringified: `[object Object]` in
 * a reasoning channel would let a wire shape this reader does not understand
 * substantiate the claim "the model reasoned".
 */
function readOpenAiStreamReasoning(choice: {
  delta?: { reasoning_content?: unknown }
  message?: { reasoning_content?: unknown }
}): string {
  if (typeof choice.delta?.reasoning_content === "string") {
    return choice.delta.reasoning_content
  }
  if (typeof choice.message?.reasoning_content === "string") {
    return choice.message.reasoning_content
  }
  return ""
}

export async function readOpenAiResponsesStream(
  response: Response,
  options: TextModelInvocationOptions,
) {
  if (!response.body) {
    throw new Error("OpenAI Responses stream did not include a readable body.")
  }
  let text = ""
  let finalResponse: OpenAiResponsesFinalPayload | null = null

  try {
    for await (const item of readSseStream(response.body, {
      signal: options.signal,
      stopOnDone: false,
    })) {
      if (item.type === "done") continue
      const payload = parseProviderSseJson(item.data, "OpenAI Responses") as {
        type?: string
        delta?: string
        message?: string
        error?: { message?: string } | string
        response?: OpenAiResponsesFinalPayload
      }
      const eventType = item.event || payload.type || ""
      if (eventType === "response.output_text.delta") {
        if (!payload.delta) continue
        text += payload.delta
        resolveOpenAiOutputDeltaObserver(options)?.(payload.delta)
        continue
      }
      if (eventType === "response.completed") {
        finalResponse = payload.response ?? null
        continue
      }
      if (
        eventType === "response.incomplete"
        || eventType === "response.failed"
        || eventType === "error"
      ) {
        const detail = typeof payload.error === "string"
          ? payload.error
          : payload.error?.message || payload.message || eventType
        throw new Error(`OpenAI Responses stream failed: ${detail}`)
      }
    }

    if (!finalResponse) {
      throw new Error("OpenAI Responses stream ended before response.completed.")
    }
  } catch (error) {
    throwAfterPartialText({
      error,
      partialText: text,
      usage: finalResponse ? extractOpenAiUsage(finalResponse, options) : null,
      signal: options.signal,
    })
  }
  const finalText = text || extractOpenAiResponsesText(finalResponse)
  return {
    text: finalText,
    usage: extractOpenAiUsage(finalResponse, options),
  }
}

function resolveOpenAiOutputDeltaObserver(options: TextModelInvocationOptions) {
  return options.responseFormat === "json"
    ? options.onStructuredTextDelta
    : options.onTextDelta
}

export function extractOpenAiUsage(
  payload: {
    id?: string
    response_id?: string
    usage?: OpenAiUsagePayload
  },
  options: TextModelInvocationOptions,
): TextModelUsage {
  // Token counts come from the OpenAI family's capability SPI parser, not from
  // an OpenAI-private reader. An unparseable or usage-less payload yields
  // "absent", which stays UNKNOWN below instead of collapsing to zero. This one
  // door call covers every OpenAI path: the buffered Chat Completions body, the
  // buffered Responses body, both SSE terminals AND the partial-output
  // envelope — every caller funnels through this extractor.
  //
  // The door PARSES OpenAI's documented cache bucket, and this tranche
  // deliberately does NOT publish it. Measured reason: the ledger's cache-cost
  // contract only prices a split it fully knows, and OpenAI's wire has no cache
  // WRITE field at all, so a published read-only split flips
  // `resolveAiUsageCacheCostDerivability` from `all_regular_upper_bound` (a
  // priced estimate) to `unavailable` — every cached OpenAI turn would silently
  // lose its cost. The identical half-known split already ships for moonshot,
  // gemini and grok, so this is one cross-family slice, not something to smuggle
  // into a migration. Pinned, with the measurement, in
  // `tests/ai-provider-openai-capability-spi.test.mts`.
  const parsed = parseCodevalancheProviderReportedUsage("openai", {
    modelId: options.modelId,
    payload,
  })
  const reported: CodevalancheProviderReportedUsage | null =
    parsed.status === "reported" ? parsed.usage : null
  return buildTextModelUsage({
    provider: "openai",
    modelId: options.modelId,
    // Response identity is not usage: it survives a payload that reported no
    // token at all, which is exactly when the parser returns "absent".
    providerRequestId: reported?.providerRequestId ?? readStringField(payload, ["id", "response_id"]),
    inputTokens: reported?.inputTokens ?? null,
    outputTokens: reported?.outputTokens ?? null,
    totalTokens: reported?.totalTokens ?? null,
  })
}

export function extractOpenAiResponsesText(payload: {
  output_text?: string
  output?: Array<{
    content?: Array<{ type?: string; text?: string }>
  }>
}) {
  if (typeof payload.output_text === "string") {
    return payload.output_text
  }

  return payload.output
    ?.flatMap((item) => item.content || [])
    .map((content) => typeof content.text === "string" ? content.text : "")
    .join("") || ""
}

function extractOpenAiStreamContent(
  content: string | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => typeof part.text === "string" ? part.text : "").join("")
}

function parseProviderSseJson(data: string, provider: string): unknown {
  try {
    return JSON.parse(data) as unknown
  } catch (error) {
    throw new Error(`${provider} stream returned invalid JSON: ${
      error instanceof Error ? error.message : String(error)
    }`)
  }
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
