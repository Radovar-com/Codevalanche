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
  buildMetaChatTranscript,
  MetaChatTranscriptError,
  type MetaChatWireMessage,
} from "./metaChatTranscript.ts"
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
import { parseCodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityRegistry.ts"
import type { CodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityKernel.ts"
import {
  readOpenAiChatCompletionsStream,
  type OpenAiChatCompletionsUsageEnvelope,
} from "./openAiStreaming.ts"
import {
  META_MUSE_SPARK_API_MODEL_ID,
  META_MUSE_SPARK_MAX_COMPLETION_TOKENS_CEILING,
  META_MUSE_SPARK_MODEL_ID,
} from "./metaModelContract.ts"

/**
 * Vendor base URL `https://api.meta.ai/v1` plus the OpenAI-compatible chat
 * path (https://dev.meta.ai/docs and .../docs/protocols/chat-completions, read
 * 2026-09-05).
 */
export const META_CHAT_COMPLETIONS_ENDPOINT = "https://api.meta.ai/v1/chat/completions"

/**
 * The credential this route reads.
 *
 * Meta documents TWO spellings and they are not interchangeable in a process
 * environment. The Model API getting-started page names `MODEL_API_KEY`; the
 * Muse Code CLI documents `META_API_KEY` and gives it priority over its stored
 * credentials. Codevalanche reads `META_API_KEY`, for two reasons that are both
 * about this process rather than about Meta: it matches the
 * `<VENDOR>_API_KEY` shape every other family here uses
 * (`MOONSHOT_API_KEY`, `ZAI_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`), and
 * `MODEL_API_KEY` is a name generic enough that an unrelated tool in the same
 * environment could own it — a credential collision is not a hypothetical when
 * the sidecar inherits a developer shell.
 */
export const META_API_KEY_ENVIRONMENT_VARIABLE = "META_API_KEY"

export {
  META_MUSE_SPARK_API_MODEL_ID,
  META_MUSE_SPARK_CONTEXT_WINDOW_TOKENS,
  META_MUSE_SPARK_MAX_COMPLETION_TOKENS_CEILING,
  META_MUSE_SPARK_MODEL_ID,
} from "./metaModelContract.ts"

const metaOutboundFetch = createCodevalancheOutboundFetch("remote_api")

export type MetaChatCompletionsRuntimeDependencies = {
  readonly outboundFetch?: (
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ) => Promise<Response>
}

export type MetaChatCompletionsErrorCode =
  | "meta_api_key_missing"
  | "meta_model_mismatch"
  | "meta_terminal_model_mismatch"
  | "meta_json_schema_unsupported"
  | "meta_tool_calling_unsupported"
  | "meta_multipart_unsupported"
  | "meta_transcript_invalid"
  | "meta_reasoning_unsupported"
  | "meta_option_unsupported"
  | "meta_auth_rejected"
  | "meta_rate_limited"
  | "meta_service_unavailable"
  | "meta_http_error"
  | "meta_network_error"
  | "meta_response_invalid"
  /**
   * The model generated, and what it generated was reasoning with no answer.
   *
   * A DISTINCT code from `meta_response_invalid`, for the same reason the
   * Moonshot route splits them: the two are opposite claims about the same
   * payload. Meta's protocol page states plainly that "Muse Spark always
   * reasons", so a turn that spends its whole completion budget reasoning is a
   * shape this route must EXPECT rather than call invalid. The reasoning text
   * itself is never displayed and never claimed as preserved — it is read for
   * exactly one decision, which refusal an answerless turn earns.
   */
  | "meta_reasoning_only_response"

export class MetaChatCompletionsError extends Error {
  readonly code: MetaChatCompletionsErrorCode
  readonly status: number | null

  constructor(
    code: MetaChatCompletionsErrorCode,
    detail: string,
    evidence: { readonly status?: number | null; readonly cause?: unknown } = {},
  ) {
    super(`${code}: ${detail}`)
    this.name = "MetaChatCompletionsError"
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

type MetaChatCompletionsRequestBody = {
  readonly model: typeof META_MUSE_SPARK_API_MODEL_ID
  readonly messages: readonly MetaChatWireMessage[]
  readonly max_completion_tokens?: number
  readonly stream?: true
  readonly stream_options?: { readonly include_usage: true }
}

type MetaChatCompletionsPayload = {
  readonly id?: string
  readonly model?: string
  readonly choices?: Array<{
    readonly message?: {
      readonly content?: string | Array<{ readonly type?: string; readonly text?: string }>
      /**
       * Typed `unknown`, not `string`, for the reason the Moonshot payload
       * gives: this route must be able to say "the wire put something here
       * that is not text" and refuse to treat it as evidence the model
       * reasoned.
       */
      readonly reasoning_content?: unknown
    }
  }>
  readonly usage?: {
    readonly prompt_tokens?: number
    readonly completion_tokens?: number
    readonly total_tokens?: number
    readonly cached_tokens?: number
    readonly prompt_tokens_details?: { readonly cached_tokens?: number }
  }
}

/**
 * Executes Codevalanche's Meta Muse Spark text route.
 *
 * It follows the same runtime credential and outbound boundary as the existing
 * native providers: this leaf reads the sidecar's `META_API_KEY` and sends the
 * caller signal to Codevalanche's `remote_api` door. It owns no retry,
 * fallback, discovery, tool or reasoning-control policy.
 *
 * WHAT IS VENDOR-ATTESTED (dev.meta.ai, read 2026-09-05) and what is not:
 *
 *  - ATTESTED: base URL `https://api.meta.ai/v1`, Bearer auth,
 *    OpenAI-compatible Chat Completions, `stream: true` SSE, the model ids and
 *    their 1M-token context, and the pricing/rate-limit table.
 *  - NOT ATTESTED field by field: the exact spelling of the output-ceiling
 *    parameter, of `stream_options.include_usage`, and of the `usage` object.
 *    Meta's instruction is "point the OpenAI SDK at the base URL and keep the
 *    rest of your code", so this route sends the current OpenAI chat spelling
 *    (`max_completion_tokens`, which is also what OpenAI requires for
 *    REASONING models, and Muse Spark always reasons) and parses BOTH usage
 *    spellings. No live call has confirmed either; see
 *    RECEIPT-meta-provider.md, "Not verified".
 *
 * SCOPE: multi-turn transcripts are carried, single-turn prompts still work.
 * Muse Spark is stateless between requests — its own documentation says so —
 * so the whole conversation travels on every request and
 * `metaChatTranscript.ts` maps it turn by turn with `assistant` surviving as
 * `assistant`.
 */
export async function invokeMetaChatCompletionsTextModel(
  options: TextModelInvocationOptions,
  dependencies: MetaChatCompletionsRuntimeDependencies = {},
): Promise<TextModelInvocationResult> {
  assertMetaMuseSparkTextInvocation(options)
  return runTextModelWithConnectionCredentials("meta", options, (signal) => invokeMetaInConnection({ ...options, signal }, dependencies))
}

async function invokeMetaInConnection(
  options: TextModelInvocationOptions,
  dependencies: MetaChatCompletionsRuntimeDependencies,
): Promise<TextModelInvocationResult> {
  assertMetaMuseSparkTextInvocation(options)
  throwIfAborted(options.signal)

  const apiKey = readCodevalancheConnectionRunCredential("meta")
  if (!apiKey) {
    throw new MetaChatCompletionsError(
      "meta_api_key_missing",
      `${META_API_KEY_ENVIRONMENT_VARIABLE} is missing. Add a Meta API key in Desktop settings.`,
    )
  }

  // Built BEFORE the try: a transcript refusal must surface as itself, not be
  // relabelled `meta_network_error` by the catch below, and must happen before
  // any socket is opened.
  const requestBody = JSON.stringify(buildMetaMuseSparkRequestBody(options))

  let response: Response
  assertCodevalancheConnectionRunCredentialsCurrent()
  try {
    response = await (dependencies.outboundFetch ?? metaOutboundFetch)(
      META_CHAT_COMPLETIONS_ENDPOINT,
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
    throw new MetaChatCompletionsError(
      "meta_network_error",
      "Meta request failed before a response was received.",
    )
  }

  if (!response.ok) {
    const error = createMetaHttpError(response.status)
    await response.body?.cancel().catch(() => undefined)
    throw error
  }

  try {
    if (options.onTextDelta) {
      const identity = createMetaStreamedIdentityCheck()
      // Collected, never published: the only thing this route does with Muse
      // Spark's reasoning is decide which refusal an answerless turn earns.
      let streamedReasoning = ""
      const result = await readOpenAiChatCompletionsStream(
        response,
        options,
        readMetaStreamUsage,
        identity.assert,
        (reasoning) => {
          streamedReasoning += reasoning
        },
      )
      if (!result.text.trim()) {
        throw createMetaNoVisibleTextError(streamedReasoning, "stream")
      }
      return {
        text: result.text,
        usage: result.usage,
        diagnostics: buildMetaDiagnostics({
          terminalModelVerified: identity.verified,
          cacheReadReported: result.usage.cacheReadInputTokens != null,
        }),
      }
    }

    const payload = await readMetaJsonResponse(response)
    assertMetaTerminalModel(payload.model)
    const text = extractMetaVisibleText(payload)
    if (!text.trim()) {
      throw createMetaNoVisibleTextError(extractMetaReasoningText(payload), "response")
    }
    // Token counts come from the capability SPI's parser, not from a
    // Meta-private reader. An unparseable or usage-less payload yields
    // "absent", which stays UNKNOWN below instead of collapsing to zero.
    const reportedUsage = parseCodevalancheProviderReportedUsage("meta", {
      modelId: options.modelId,
      payload,
    })
    const reported = reportedUsage.status === "reported" ? reportedUsage.usage : null
    return {
      text,
      usage: buildMetaUsage(payload, options, reported),
      diagnostics: buildMetaDiagnostics({
        terminalModelVerified: typeof payload.model === "string",
        cacheReadReported: reported?.cacheReadInputTokens != null,
      }),
    }
  } catch (error) {
    if (isTextModelPartialOutputError(error)) {
      // The usage on this error was already built by `readMetaStreamUsage`
      // inside the stream reader, so it is Meta-labelled and door-read before
      // it ever gets here. Nothing left to relabel.
      throw new TextModelPartialOutputError({
        partialText: error.partialText,
        usage: error.usage,
        aborted: error.aborted,
        cause: error.cause,
      })
    }
    if (error instanceof MetaChatCompletionsError) throw error
    if (options.signal?.aborted) throwIfAborted(options.signal)
    throw new MetaChatCompletionsError(
      "meta_response_invalid",
      "Meta returned an invalid chat-completions response.",
      { cause: error },
    )
  }
}

function assertMetaMuseSparkTextInvocation(options: TextModelInvocationOptions): void {
  if (options.modelId !== META_MUSE_SPARK_MODEL_ID) {
    throw new MetaChatCompletionsError(
      "meta_model_mismatch",
      `Model "${options.modelId}" is not the fixed Meta Muse Spark route.`,
    )
  }
  if (!isTextModelTextPrompt(options.prompt)) {
    if (isTextModelMultipartPrompt(options.prompt)) {
      throw new MetaChatCompletionsError(
        "meta_multipart_unsupported",
        "The Codevalanche Meta route accepts text prompts only.",
      )
    }
    throw new MetaChatCompletionsError(
      "meta_option_unsupported",
      "The Codevalanche Meta route accepts text prompts only.",
    )
  }
  if (options.responseFormat === "json" || options.jsonSchema !== undefined) {
    throw new MetaChatCompletionsError(
      "meta_json_schema_unsupported",
      "The Codevalanche Meta route does not expose structured output.",
    )
  }
  // Muse Spark "always reasons" and Meta publishes no `reasoning_effort`
  // control for it, so there is nothing for Codevalanche's six-level
  // vocabulary to map onto. Inventing a mapping would silently change how much
  // the user pays to think. The control is refused; the model reasons at the
  // vendor's own setting.
  if (options.reasoningEffort !== undefined) {
    throw new MetaChatCompletionsError(
      "meta_reasoning_unsupported",
      "Codevalanche reasoning controls are not mapped for Meta Muse Spark; it reasons at the vendor default.",
    )
  }
  if (options.onStructuredTextDelta !== undefined) {
    throw new MetaChatCompletionsError(
      "meta_option_unsupported",
      "The Codevalanche Meta route publishes plain text only.",
    )
  }
  if (options.maxOutputTokens !== undefined && (
    !Number.isSafeInteger(options.maxOutputTokens)
    || options.maxOutputTokens <= 0
    || options.maxOutputTokens > META_MUSE_SPARK_MAX_COMPLETION_TOKENS_CEILING
  )) {
    throw new MetaChatCompletionsError(
      "meta_option_unsupported",
      `max_completion_tokens must be an integer between 1 and ${META_MUSE_SPARK_MAX_COMPLETION_TOKENS_CEILING}.`,
    )
  }
  // `temperature` is deliberately NOT validated or refused here, and not sent
  // either. Meta's protocol page recommends leaving `temperature` and `top_p`
  // at their defaults on a reasoning model and says to use clearer
  // instructions rather than a lower temperature. Codevalanche's chat surface
  // always supplies a temperature, so refusing would make the route unusable
  // while forwarding an unmeasured value would quietly degrade it. It is
  // dropped, and the drop is reported in diagnostics rather than happening
  // silently.
}

function buildMetaMuseSparkRequestBody(
  options: TextModelInvocationOptions,
): MetaChatCompletionsRequestBody {
  return {
    model: META_MUSE_SPARK_API_MODEL_ID,
    messages: buildMetaMuseSparkTranscript(options),
    // Absent means Meta's own server default applies; Codevalanche never sends
    // a ceiling it was not given.
    ...(typeof options.maxOutputTokens === "number"
      ? { max_completion_tokens: options.maxOutputTokens }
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
 * before any socket exists, and they keep the Meta error vocabulary so the
 * caller sees one error family for this route.
 */
function buildMetaMuseSparkTranscript(
  options: TextModelInvocationOptions,
): readonly MetaChatWireMessage[] {
  try {
    return buildMetaChatTranscript({
      systemInstruction: options.systemInstruction,
      prompt: options.prompt as Parameters<typeof buildMetaChatTranscript>[0]["prompt"],
    })
  } catch (error) {
    if (error instanceof MetaChatTranscriptError) {
      throw new MetaChatCompletionsError("meta_transcript_invalid", error.message, {
        cause: error,
      })
    }
    throw error
  }
}

function createMetaHttpError(status: number): MetaChatCompletionsError {
  if (status === 401 || status === 403) {
    return new MetaChatCompletionsError(
      "meta_auth_rejected",
      "Meta rejected the API credential. Update the Meta API key in Desktop settings.",
      { status },
    )
  }
  if (status === 429) {
    return new MetaChatCompletionsError(
      "meta_rate_limited",
      "Meta rate-limited the selected request. Retry it explicitly later.",
      { status },
    )
  }
  if (status >= 500) {
    return new MetaChatCompletionsError(
      "meta_service_unavailable",
      "Meta could not complete the selected request.",
      { status },
    )
  }
  return new MetaChatCompletionsError(
    "meta_http_error",
    `Meta rejected the selected request with HTTP ${status}.`,
    { status },
  )
}

async function readMetaJsonResponse(response: Response): Promise<MetaChatCompletionsPayload> {
  const raw = await response.text()
  if (!raw.trim()) {
    throw new MetaChatCompletionsError(
      "meta_response_invalid",
      "Meta returned an empty response.",
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(raw) as unknown
  } catch (error) {
    throw new MetaChatCompletionsError(
      "meta_response_invalid",
      "Meta returned malformed JSON.",
      { cause: error },
    )
  }
  if (!isRecord(payload)) {
    throw new MetaChatCompletionsError(
      "meta_response_invalid",
      "Meta returned an invalid response object.",
    )
  }
  return payload as MetaChatCompletionsPayload
}

function assertMetaTerminalModel(model: string | undefined): void {
  if (model === undefined) return
  if (model !== META_MUSE_SPARK_API_MODEL_ID) {
    throw new MetaChatCompletionsError(
      "meta_terminal_model_mismatch",
      `Meta terminal model "${model}" differs from selected model "${META_MUSE_SPARK_MODEL_ID}".`,
    )
  }
}

/**
 * The streaming half of the terminal-model check, built in from the start
 * rather than left as a residual the way Moonshot's was.
 *
 * `verified` is a MEASUREMENT, not a default: it flips only when the wire
 * actually named the selected model. A stream that names nothing leaves it
 * false and the diagnostic says unverified. There is no branch here in which
 * an unchecked stream reads as checked — which matters more here than
 * elsewhere, because Meta hosts several Muse Spark versions behind one base
 * URL and substituting one for another is a silent mis-ledgering.
 */
function createMetaStreamedIdentityCheck(): {
  readonly assert: (model: string | undefined) => void
  readonly verified: boolean
} {
  let verified = false
  return {
    assert(model: string | undefined) {
      assertMetaTerminalModel(model)
      if (typeof model === "string") verified = true
    },
    get verified() {
      return verified
    },
  }
}

function extractMetaVisibleText(payload: MetaChatCompletionsPayload): string {
  const content = payload.choices?.[0]?.message?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => typeof part.text === "string" ? part.text : "")
    .join("")
}

/**
 * The reasoning channel, read and DELIBERATELY not returned to the caller.
 * Nothing here flows into `text`, into a delta, or into a diagnostic.
 */
function extractMetaReasoningText(payload: MetaChatCompletionsPayload): string {
  const reasoning = payload.choices?.[0]?.message?.reasoning_content
  return typeof reasoning === "string" ? reasoning : ""
}

/**
 * The single decision both paths make when a turn produced no answer.
 *
 * `trim()` is the fail-closed direction: the reasoning-only code ASSERTS the
 * model reasoned, whitespace cannot substantiate that assertion, so blank
 * reasoning falls back to the weaker but still-true invalid-response code.
 * Neither outcome ever returns an empty turn to the caller as an answer.
 */
function createMetaNoVisibleTextError(
  reasoningText: string,
  surface: "response" | "stream",
): MetaChatCompletionsError {
  if (reasoningText.trim()) {
    return new MetaChatCompletionsError(
      "meta_reasoning_only_response",
      `Meta ${surface} carried reasoning but no answer text; Muse Spark spent the turn thinking and produced nothing to show.`,
    )
  }
  return new MetaChatCompletionsError(
    "meta_response_invalid",
    `Meta ${surface} did not include visible text output.`,
  )
}

/**
 * Everything `buildMetaUsage` is allowed to read off a wire envelope directly:
 * the response id, and nothing else. Deliberately NOT
 * `MetaChatCompletionsPayload` — the streaming terminal envelope structurally
 * carries no `model` and no `choices`, and narrowing the parameter turns a
 * future reach for them into a compile error instead of a runtime `undefined`.
 */
type MetaResponseIdentityEnvelope = {
  readonly id?: string
}

/**
 * Meta reuses the OpenAI chat-completions wire shape, not its identity: the
 * ledger must record the provider that was actually billed. Reading the counts
 * through Meta's own capability SPI rather than the shared OpenAI reader is
 * what lets a cached-token field survive on either spelling.
 */
function buildMetaUsage(
  payload: MetaResponseIdentityEnvelope,
  options: TextModelInvocationOptions,
  reported: CodevalancheProviderReportedUsage | null,
): TextModelUsage {
  return buildTextModelUsage({
    provider: "meta",
    modelId: options.modelId,
    // Response identity is not usage: it survives a payload that reported no
    // token at all, which is exactly when the parser returns "absent".
    providerRequestId: reported?.providerRequestId ?? readStringField(payload, ["id"]),
    inputTokens: reported?.inputTokens ?? null,
    outputTokens: reported?.outputTokens ?? null,
    totalTokens: reported?.totalTokens ?? null,
    cacheReadInputTokens: reported?.cacheReadInputTokens ?? null,
  })
}

/**
 * The streaming path reads its token counts through the same capability SPI
 * door as the buffered path: the shared SSE reader hands this route the
 * terminal usage envelope verbatim, so Meta's own parser — not the generic
 * OpenAI reader — decides what the wire reported, on the completed stream AND
 * on a partial-output failure.
 */
function readMetaStreamUsage(
  payload: OpenAiChatCompletionsUsageEnvelope,
  options: TextModelInvocationOptions,
): TextModelUsage {
  const parsed = parseCodevalancheProviderReportedUsage("meta", {
    modelId: options.modelId,
    payload,
  })
  return buildMetaUsage(
    payload,
    options,
    parsed.status === "reported" ? parsed.usage : null,
  )
}

/**
 * Facts about what this exact call did and did not verify.
 *
 * `metaTemperatureDropped` is unconditional rather than conditional on the
 * caller having supplied one: this route sends no `temperature` on any turn,
 * so the honest statement is that the vendor default is always in force. A
 * flag that reads false when the caller happened to send nothing would invite
 * the opposite reading.
 */
function buildMetaDiagnostics(observed: {
  readonly terminalModelVerified: boolean
  readonly cacheReadReported: boolean
}): Record<string, unknown> {
  return {
    metaTemperatureDropped: true,
    metaTerminalModelVerified: observed.terminalModelVerified,
    metaCacheReadReported: observed.cacheReadReported,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
