import {
  createCodevalancheOutboundFetch,
  type CodevalancheOutboundFetchInit,
} from "../../runtime/codevalancheOutboundHttpClient.ts"
import { throwIfAborted } from "../abort.ts"
import {
  isTextModelPartialOutputError,
  TextModelPartialOutputError,
} from "../textModelPartialOutputError.ts"
import {
  isTextModelMultipartPrompt,
  isTextModelTextPrompt,
} from "../textModelMessages.ts"
import {
  buildDeepSeekChatTranscript,
  DeepSeekChatTranscriptError,
  type DeepSeekChatWireMessage,
} from "./deepseekChatTranscript.ts"
import {
  buildTextModelUsage,
  readStringField,
} from "../textModelUsage.ts"
import { assertCodevalancheConnectionRunCredentialsCurrent, readCodevalancheConnectionRunCredential } from "../../desktop/codevalancheConnectionsRunCredentials.ts"
import { runTextModelWithConnectionCredentials } from "./connectionHttpCredentials.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
  TextModelUsage,
} from "../textModelTypes.ts"
import type { CodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityKernel.ts"
import { parseDeepSeekReportedUsage } from "./deepseekCapabilitySpi.ts"
import {
  readOpenAiChatCompletionsStream,
  type OpenAiChatCompletionsUsageEnvelope,
} from "./openAiStreaming.ts"
import {
  resolveDeepSeekModel,
  type DeepSeekModelDefinition,
} from "./deepseekModelContract.ts"

export const DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT =
  "https://api.deepseek.com/v1/chat/completions"

/**
 * Model identity lives in the browser-safe contract beside this file, because
 * the picker and Settings need it and must not reach transport or pricing to
 * get it. Re-exported here so server-side importers keep one name.
 */
export {
  DEEPSEEK_FLASH_MODEL_ID,
  DEEPSEEK_V4_PRO_MODEL_ID,
  DEEPSEEK_FLASH_API_MODEL_ID,
  DEEPSEEK_V4_PRO_API_MODEL_ID,
  DEEPSEEK_MODELS,
  resolveDeepSeekModel,
} from "./deepseekModelContract.ts"

const deepseekOutboundFetch = createCodevalancheOutboundFetch("remote_api")

export type DeepSeekChatCompletionsRuntimeDependencies = {
  readonly outboundFetch?: (
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ) => Promise<Response>
}

export type DeepSeekChatCompletionsErrorCode =
  | "deepseek_api_key_missing"
  | "deepseek_model_mismatch"
  | "deepseek_terminal_model_mismatch"
  | "deepseek_json_schema_unsupported"
  | "deepseek_tool_calling_unsupported"
  | "deepseek_multipart_unsupported"
  | "deepseek_transcript_invalid"
  | "deepseek_reasoning_unsupported"
  | "deepseek_option_unsupported"
  | "deepseek_auth_rejected"
  | "deepseek_insufficient_balance"
  | "deepseek_rate_limited"
  | "deepseek_service_unavailable"
  | "deepseek_http_error"
  | "deepseek_network_error"
  | "deepseek_response_invalid"
  /**
   * The model generated, and what it generated was reasoning with no answer.
   *
   * THE DEFECT CLASS THIS CODE EXISTS FOR, and DeepSeek is the family most
   * exposed to it in the whole registry. A thinking-mode route shares ONE
   * `max_tokens` budget between the reasoning it hides and the answer it shows,
   * so a turn that reasons to the ceiling returns `content: ""` with a full
   * `reasoning_content` and a `completion_tokens` in the thousands. The user
   * paid for every one of those tokens.
   *
   * Reporting that as `deepseek_response_invalid` — or worse, returning the
   * empty string as the answer — is the misattribution measured twice today on
   * two different providers and once before on gemma-4-12B: a full, billed
   * generation published as a defect or as silence. It is a DISTINCT code from
   * `deepseek_response_invalid` for the reason `lib/ai/textModelProviderError.ts`
   * gives for splitting `reasoning_only_response` off `empty_response` — the two
   * are opposite claims about the same payload.
   *
   * The reasoning itself still never reaches the answer channel. This code is
   * how the route says "the model reasoned and did not answer" without ever
   * being tempted to show the reasoning as the answer.
   */
  | "deepseek_reasoning_only_response"

export class DeepSeekChatCompletionsError extends Error {
  readonly code: DeepSeekChatCompletionsErrorCode
  readonly status: number | null

  constructor(
    code: DeepSeekChatCompletionsErrorCode,
    detail: string,
    evidence: { readonly status?: number | null; readonly cause?: unknown } = {},
  ) {
    super(`${code}: ${detail}`)
    this.name = "DeepSeekChatCompletionsError"
    this.code = code
    this.status = evidence.status ?? null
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

type DeepSeekChatCompletionsRequestBody = {
  readonly model: string
  readonly messages: readonly DeepSeekChatWireMessage[]
  readonly max_tokens?: number
  readonly temperature?: number
  readonly stream?: true
  readonly stream_options?: { readonly include_usage: true }
}

type DeepSeekChatCompletionsPayload = {
  readonly id?: string
  readonly model?: string
  readonly choices?: Array<{
    readonly message?: {
      readonly content?: string | Array<{ readonly type?: string; readonly text?: string }>
      /**
       * Typed `unknown`, not `string`: this route must be able to say "the wire
       * put something here that is not text" and refuse to treat it as evidence
       * the model reasoned. Declaring it `string` would let a wire shape nobody
       * verified satisfy the check by construction.
       */
      readonly reasoning_content?: unknown
    }
  }>
  readonly usage?: unknown
}

/**
 * Executes Codevalanche's DeepSeek chat-completions route.
 *
 * It follows the same runtime credential and outbound boundary as the existing
 * native providers: this leaf reads the sidecar's DEEPSEEK_API_KEY and sends the
 * caller signal to Codevalanche's `remote_api` door. It owns no retry, fallback,
 * discovery, tool, or reasoning-control policy.
 *
 * SHAPE: this is `moonshotChatCompletionsRuntime.ts` applied to the second
 * family in the same dialect, deliberately and almost line for line, because
 * the gap analysis named that reuse the largest legitimate one available and
 * named the alternative — copying the Ollama/LM Studio external-engine clients
 * — as architecturally backwards. The shared asset is Codevalanche's OWN
 * `openAiStreaming.ts` reader, already proven by `openai.ts` and `moonshot.ts`.
 *
 * WHAT DIFFERS FROM MOONSHOT, and each difference is a vendor fact rather than
 * a preference:
 *  - TWO models instead of one, resolved through the browser-safe contract's
 *    exact-match table. Both current routes can answer in
 *    `reasoning_content`.
 *  - `max_tokens` is DeepSeek's ceiling parameter (Moonshot renamed it
 *    `max_completion_tokens`), and its ceiling is PER MODEL.
 *  - `temperature` is DROPPED on every route that declares
 *    `emitsReasoningContent`, which today is both of them: the vendor
 *    documents that thinking mode ignores the field. Moonshot
 *    drops it always. The drop is reported in diagnostics either way rather
 *    than happening silently.
 *  - Usage is read through `parseDeepSeekReportedUsage` directly rather than
 *    through the kernel's registry door, because this family's SPI is not
 *    registered in `codevalancheProviderCapabilityRegistry.ts` yet — that file
 *    belongs to another lane this session. Registering `DEEPSEEK_CAPABILITY_SPI`
 *    is a recorded touchpoint. The parser is the SAME function either way, so
 *    the counts and the absent-is-unknown discipline are identical; what is
 *    missing until registration is only the alias normalization the door adds.
 */
export async function invokeDeepSeekChatCompletionsTextModel(
  options: TextModelInvocationOptions,
  dependencies: DeepSeekChatCompletionsRuntimeDependencies = {},
): Promise<TextModelInvocationResult> {
  assertDeepSeekTextInvocation(options)
  return runTextModelWithConnectionCredentials("deepseek", options, (signal) => invokeDeepSeekInConnection({ ...options, signal }, dependencies))
}

async function invokeDeepSeekInConnection(
  options: TextModelInvocationOptions,
  dependencies: DeepSeekChatCompletionsRuntimeDependencies,
): Promise<TextModelInvocationResult> {
  const model = assertDeepSeekTextInvocation(options)
  throwIfAborted(options.signal)

  const apiKey = readCodevalancheConnectionRunCredential("deepseek")
  if (!apiKey) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_api_key_missing",
      "DEEPSEEK_API_KEY is missing. Add a DeepSeek API key in Desktop settings.",
    )
  }

  // Built BEFORE the try: a transcript refusal must surface as itself, not be
  // relabelled `deepseek_network_error` by the catch below, and must happen
  // before any socket is opened.
  const requestBody = JSON.stringify(buildDeepSeekRequestBody(options, model))

  let response: Response
  assertCodevalancheConnectionRunCredentialsCurrent()
  try {
    response = await (dependencies.outboundFetch ?? deepseekOutboundFetch)(
      DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT,
      {
        beforeDispatch: assertCodevalancheConnectionRunCredentialsCurrent,
        method: "POST",
        redirect: "error",
        signal: options.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: requestBody,
      },
    )
  } catch (_error) {
    assertCodevalancheConnectionRunCredentialsCurrent()
    if (options.signal?.aborted) throwIfAborted(options.signal)
    throw new DeepSeekChatCompletionsError(
      "deepseek_network_error",
      "DeepSeek request failed before a response was received.",
    )
  }

  if (!response.ok) {
    const error = createDeepSeekHttpError(response.status)
    await response.body?.cancel().catch(() => undefined)
    throw error
  }

  try {
    if (options.onTextDelta) {
      const identity = createDeepSeekStreamedIdentityCheck(model)
      // Collected, never published: the only thing this route does with
      // DeepSeek's reasoning is decide which refusal an answerless turn earns.
      // It is a LOCAL accumulator rather than a field on the reader's result,
      // because OpenAI's own route spreads that result into its invocation
      // result, and a reasoning field there would become product-visible on
      // every OpenAI turn.
      let streamedReasoning = ""
      const result = await readOpenAiChatCompletionsStream(
        response,
        options,
        (payload, invocation) => readDeepSeekStreamUsage(payload, invocation),
        identity.assert,
        (reasoning) => {
          streamedReasoning += reasoning
        },
      )
      if (!result.text.trim()) {
        throw createDeepSeekNoVisibleTextError(streamedReasoning, "stream", model)
      }
      return {
        text: result.text,
        usage: result.usage,
        diagnostics: buildDeepSeekDiagnostics(options, model, {
          terminalModelVerified: identity.verified,
          cacheReadReported: result.usage.cacheReadInputTokens != null,
        }),
      }
    }

    const payload = await readDeepSeekJsonResponse(response)
    assertDeepSeekTerminalModel(payload.model, model)
    const text = extractDeepSeekVisibleText(payload)
    if (!text.trim()) {
      throw createDeepSeekNoVisibleTextError(
        extractDeepSeekReasoningText(payload),
        "response",
        model,
      )
    }
    // Token counts come from this family's own parser. An unparseable or
    // usage-less payload yields "absent", which stays UNKNOWN below instead of
    // collapsing to zero.
    const reportedUsage = parseDeepSeekReportedUsage({ payload })
    const reported = reportedUsage.status === "reported" ? reportedUsage.usage : null
    return {
      text,
      usage: buildDeepSeekUsage(payload, options, reported),
      diagnostics: buildDeepSeekDiagnostics(options, model, {
        terminalModelVerified: typeof payload.model === "string",
        cacheReadReported: reported?.cacheReadInputTokens != null,
      }),
    }
  } catch (error) {
    if (isTextModelPartialOutputError(error)) {
      // The usage on this error was already built by `readDeepSeekStreamUsage`
      // inside the stream reader, so it is DeepSeek-labelled and parsed by this
      // family before it ever gets here. Nothing left to relabel.
      throw new TextModelPartialOutputError({
        partialText: error.partialText,
        usage: error.usage,
        aborted: error.aborted,
        cause: error.cause,
      })
    }
    if (error instanceof DeepSeekChatCompletionsError) throw error
    if (options.signal?.aborted) throwIfAborted(options.signal)
    throw new DeepSeekChatCompletionsError(
      "deepseek_response_invalid",
      "DeepSeek returned an invalid chat-completions response.",
      { cause: error },
    )
  }
}

/**
 * Returns the resolved route, so no caller downstream re-derives it from the
 * raw string and no second lookup can disagree with this one.
 */
function assertDeepSeekTextInvocation(
  options: TextModelInvocationOptions,
): DeepSeekModelDefinition {
  const model = resolveDeepSeekModel(options.modelId)
  if (!model) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_model_mismatch",
      `Model "${options.modelId}" is not a Codevalanche DeepSeek route.`,
    )
  }
  if (!isTextModelTextPrompt(options.prompt)) {
    if (isTextModelMultipartPrompt(options.prompt)) {
      throw new DeepSeekChatCompletionsError(
        "deepseek_multipart_unsupported",
        "The Codevalanche DeepSeek route accepts text prompts only.",
      )
    }
    throw new DeepSeekChatCompletionsError(
      "deepseek_option_unsupported",
      "The Codevalanche DeepSeek route accepts text prompts only.",
    )
  }
  if (options.responseFormat === "json" || options.jsonSchema !== undefined) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_json_schema_unsupported",
      "The Codevalanche DeepSeek route does not expose structured output.",
    )
  }
  // DeepSeek exposes no `reasoning_effort` control at all: thinking mode
  // decides its own reasoning depth and the caller sets no budget. Codevalanche's
  // six-level vocabulary therefore has nothing to map onto, and accepting the
  // option would let a user believe they had changed what they pay to think.
  if (options.reasoningEffort !== undefined) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_reasoning_unsupported",
      "Codevalanche reasoning controls are not mapped for DeepSeek; its thinking mode sets its own reasoning depth.",
    )
  }
  if (options.onStructuredTextDelta !== undefined) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_option_unsupported",
      "The Codevalanche DeepSeek route publishes plain text only.",
    )
  }
  if (options.maxOutputTokens !== undefined && (
    !Number.isSafeInteger(options.maxOutputTokens)
    || options.maxOutputTokens <= 0
    || options.maxOutputTokens > model.maxOutputTokens
  )) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_option_unsupported",
      `max_tokens must be an integer between 1 and ${model.maxOutputTokens} for ${model.apiModelId}.`,
    )
  }
  return model
}

function buildDeepSeekRequestBody(
  options: TextModelInvocationOptions,
  model: DeepSeekModelDefinition,
): DeepSeekChatCompletionsRequestBody {
  return {
    model: model.apiModelId,
    messages: buildDeepSeekTranscript(options),
    ...(typeof options.maxOutputTokens === "number"
      ? { max_tokens: options.maxOutputTokens }
      : {}),
    // Honored where the vendor honors it, dropped where the vendor documents
    // that it is ignored. Sending it to a thinking-mode route anyway would put a
    // parameter on the wire that changes nothing while reading, to anyone
    // inspecting the request, as though it did.
    ...(typeof options.temperature === "number" && !model.emitsReasoningContent
      ? { temperature: options.temperature }
      : {}),
    ...(options.onTextDelta
      ? {
          stream: true as const,
          stream_options: { include_usage: true as const },
        }
      : {}),
  }
}

/**
 * Transcript failures are refusals, not transport failures: they are raised
 * before any socket exists, and they keep the DeepSeek error vocabulary so the
 * caller sees one error family for this route.
 */
function buildDeepSeekTranscript(
  options: TextModelInvocationOptions,
): readonly DeepSeekChatWireMessage[] {
  try {
    return buildDeepSeekChatTranscript({
      systemInstruction: options.systemInstruction,
      prompt: options.prompt as Parameters<typeof buildDeepSeekChatTranscript>[0]["prompt"],
    })
  } catch (error) {
    if (error instanceof DeepSeekChatTranscriptError) {
      throw new DeepSeekChatCompletionsError("deepseek_transcript_invalid", error.message, {
        cause: error,
      })
    }
    throw error
  }
}

function createDeepSeekHttpError(status: number): DeepSeekChatCompletionsError {
  if (status === 401 || status === 403) {
    return new DeepSeekChatCompletionsError(
      "deepseek_auth_rejected",
      "DeepSeek rejected the API credential. Update the DeepSeek API key in Desktop settings.",
      { status },
    )
  }
  // DeepSeek's documented spelling for an exhausted prepaid balance. It is a
  // SEPARATE cause from auth and from rate limiting on purpose: the three need
  // three different things from the user (re-key, top up, wait), and collapsing
  // them into one "provider said no" would send a user to the wrong remedy.
  if (status === 402) {
    return new DeepSeekChatCompletionsError(
      "deepseek_insufficient_balance",
      "The DeepSeek account has insufficient balance. Top up the DeepSeek account to continue.",
      { status },
    )
  }
  if (status === 429) {
    return new DeepSeekChatCompletionsError(
      "deepseek_rate_limited",
      "DeepSeek rate-limited the selected request. Retry it explicitly later.",
      { status },
    )
  }
  if (status >= 500) {
    return new DeepSeekChatCompletionsError(
      "deepseek_service_unavailable",
      "DeepSeek could not complete the selected request.",
      { status },
    )
  }
  return new DeepSeekChatCompletionsError(
    "deepseek_http_error",
    `DeepSeek rejected the selected request with HTTP ${status}.`,
    { status },
  )
}

async function readDeepSeekJsonResponse(
  response: Response,
): Promise<DeepSeekChatCompletionsPayload> {
  const raw = await response.text()
  if (!raw.trim()) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_response_invalid",
      "DeepSeek returned an empty response.",
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(raw) as unknown
  } catch (error) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_response_invalid",
      "DeepSeek returned malformed JSON.",
      { cause: error },
    )
  }
  if (!isRecord(payload)) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_response_invalid",
      "DeepSeek returned an invalid response object.",
    )
  }
  return payload as DeepSeekChatCompletionsPayload
}

function assertDeepSeekTerminalModel(
  wireModel: string | undefined,
  model: DeepSeekModelDefinition,
): void {
  if (wireModel === undefined) return
  if (wireModel !== model.apiModelId) {
    throw new DeepSeekChatCompletionsError(
      "deepseek_terminal_model_mismatch",
      `DeepSeek terminal model "${wireModel}" differs from selected model "${model.modelId}".`,
    )
  }
}

/**
 * The streaming half of the terminal-model check the buffered path runs.
 *
 * An OpenAI-shaped chunk carries `model`; without this the shared reader would
 * receive it and throw it away, so a substituted model could answer a streamed
 * turn and be ledgered under the id Codevalanche selected — and on a two-model
 * family that substitution is cheaper than on a one-model family, because
 * `deepseek-flash` answering a `deepseek-v4-pro` request is a plausible
 * server-side downgrade rather than an obvious foreign model.
 *
 * `verified` is a MEASUREMENT, not a default. It flips only when the wire
 * actually named the selected model; a stream that named nothing leaves it
 * false and the diagnostic says unverified. There is no branch here in which an
 * unchecked stream reads as checked.
 */
function createDeepSeekStreamedIdentityCheck(model: DeepSeekModelDefinition): {
  readonly assert: (wireModel: string | undefined) => void
  readonly verified: boolean
} {
  let verified = false
  return {
    assert(wireModel: string | undefined) {
      assertDeepSeekTerminalModel(wireModel, model)
      if (typeof wireModel === "string") verified = true
    },
    get verified() {
      return verified
    },
  }
}

function extractDeepSeekVisibleText(payload: DeepSeekChatCompletionsPayload): string {
  const content = payload.choices?.[0]?.message?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => typeof part.text === "string" ? part.text : "")
    .join("")
}

/**
 * The reasoning channel, read and DELIBERATELY not returned to the caller.
 *
 * It exists for exactly one decision: which refusal an answerless turn earns.
 * Nothing here flows into `text`, into a delta, or into a diagnostic, so
 * DeepSeek's chain of thought never reaches the user's answer bubble. What it
 * buys is the ability to tell a silent provider apart from a thinking one.
 */
function extractDeepSeekReasoningText(payload: DeepSeekChatCompletionsPayload): string {
  const reasoning = payload.choices?.[0]?.message?.reasoning_content
  return typeof reasoning === "string" ? reasoning : ""
}

/**
 * THE single decision both paths make when a turn produced no answer, and the
 * one this lane's delete-the-line drill targets.
 *
 * `trim()` is the fail-closed direction, copied from the Moonshot and
 * local-engine precedent rather than re-derived: the reasoning-only code
 * ASSERTS the model reasoned, whitespace cannot substantiate that assertion, so
 * blank reasoning falls back to the weaker but still-true invalid-response
 * code. There is no branch here in which an empty turn is returned to the
 * caller as an answer — both outcomes are refusals, and which one is thrown is
 * a statement about what the wire actually carried.
 */
function createDeepSeekNoVisibleTextError(
  reasoningText: string,
  surface: "response" | "stream",
  model: DeepSeekModelDefinition,
): DeepSeekChatCompletionsError {
  if (reasoningText.trim()) {
    return new DeepSeekChatCompletionsError(
      "deepseek_reasoning_only_response",
      `DeepSeek ${surface} carried reasoning but no answer text; ${model.apiModelId} spent the turn`
      + " thinking and produced nothing to show. The tokens were still generated and billed.",
    )
  }
  return new DeepSeekChatCompletionsError(
    "deepseek_response_invalid",
    `DeepSeek ${surface} did not include visible text output.`,
  )
}

/**
 * Everything `buildDeepSeekUsage` is allowed to read off a wire envelope
 * directly: the response id, and nothing else.
 *
 * It is deliberately NOT `DeepSeekChatCompletionsPayload`. Two envelopes reach
 * this builder — the buffered JSON body, which carries `model` and `choices`,
 * and the streaming TERMINAL envelope, which structurally carries neither.
 * Narrowing the parameter turns a future edit that reaches for `model` off the
 * streaming envelope into a compile error instead of a runtime `undefined`.
 *
 * Terminal-model identity is therefore NOT read here. It travels on its own
 * typed channel — `assertDeepSeekTerminalModel`.
 */
type DeepSeekResponseIdentityEnvelope = {
  readonly id?: string
}

function buildDeepSeekUsage(
  payload: DeepSeekResponseIdentityEnvelope,
  options: TextModelInvocationOptions,
  reported: CodevalancheProviderReportedUsage | null,
): TextModelUsage {
  return buildTextModelUsage({
    provider: "deepseek",
    modelId: options.modelId,
    // Response identity is not usage: it survives a payload that reported no
    // token at all, which is exactly when the parser returns "absent".
    providerRequestId: reported?.providerRequestId ?? readStringField(payload, ["id"]),
    inputTokens: reported?.inputTokens ?? null,
    outputTokens: reported?.outputTokens ?? null,
    totalTokens: reported?.totalTokens ?? null,
    cacheReadInputTokens: reported?.cacheReadInputTokens ?? null,
    reasoningOutputTokens: reported?.reasoningOutputTokens ?? null,
  })
}

/**
 * The streaming usage door. The shared SSE reader calls this with the terminal
 * usage envelope exactly as the wire spelled it, so the counts come from
 * DeepSeek's own parser and not from the generic OpenAI reader — which is what
 * lets `prompt_cache_hit_tokens` survive a streamed turn. Same parser, same
 * absent-is-unknown reading, as the buffered path.
 */
function readDeepSeekStreamUsage(
  payload: OpenAiChatCompletionsUsageEnvelope,
  options: TextModelInvocationOptions,
): TextModelUsage {
  const parsed = parseDeepSeekReportedUsage({ payload })
  return buildDeepSeekUsage(
    payload,
    options,
    parsed.status === "reported" ? parsed.usage : null,
  )
}

/**
 * Facts about what this exact call did and did not verify. Codevalanche drops the
 * caller's `temperature` on a thinking-mode route because the vendor documents
 * that the field is ignored there; saying so here keeps that from being a
 * silent behavior.
 */
function buildDeepSeekDiagnostics(
  options: TextModelInvocationOptions,
  model: DeepSeekModelDefinition,
  observed: {
    readonly terminalModelVerified: boolean
    readonly cacheReadReported: boolean
  },
): Record<string, unknown> {
  return {
    deepseekTemperatureDropped:
      options.temperature !== undefined && model.emitsReasoningContent,
    deepseekTerminalModelVerified: observed.terminalModelVerified,
    deepseekCacheReadReported: observed.cacheReadReported,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
