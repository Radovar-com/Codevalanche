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
  buildMoonshotChatTranscript,
  MoonshotChatTranscriptError,
  type MoonshotChatWireMessage,
} from "./moonshotChatTranscript.ts"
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
  MOONSHOT_KIMI_K3_API_MODEL_ID,
  MOONSHOT_KIMI_K3_MAX_COMPLETION_TOKENS_CEILING,
  MOONSHOT_KIMI_K3_MODEL_ID,
} from "./moonshotModelContract.ts"

export const MOONSHOT_CHAT_COMPLETIONS_ENDPOINT =
  "https://api.moonshot.ai/v1/chat/completions"

/**
 * Model identity lives in the browser-safe contract beside this file, because
 * the picker and Settings need it and must not reach transport or pricing to
 * get it. Re-exported here so existing server-side importers keep one name.
 *
 * The remaining vendor-documented behaviors this runtime enforces:
 * - `temperature`: FIXED at 1.0 for kimi-k3 and must be omitted from requests.
 *   It is not a Codevalanche-side preference this route may honor.
 * - `reasoning_effort`: "low" | "high" | "max", server default "max". Codevalanche's
 *   own six-level vocabulary has no attested mapping onto those three, so V1
 *   sends nothing and inherits the server default.
 */
export {
  MOONSHOT_KIMI_K3_API_MODEL_ID,
  MOONSHOT_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  MOONSHOT_KIMI_K3_MAX_COMPLETION_TOKENS_CEILING,
  MOONSHOT_KIMI_K3_MODEL_ID,
} from "./moonshotModelContract.ts"

const moonshotOutboundFetch = createCodevalancheOutboundFetch("remote_api")

export type MoonshotChatCompletionsRuntimeDependencies = {
  readonly outboundFetch?: (
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ) => Promise<Response>
}

export type MoonshotChatCompletionsErrorCode =
  | "moonshot_api_key_missing"
  | "moonshot_model_mismatch"
  | "moonshot_terminal_model_mismatch"
  | "moonshot_json_schema_unsupported"
  | "moonshot_tool_calling_unsupported"
  | "moonshot_multipart_unsupported"
  | "moonshot_transcript_invalid"
  | "moonshot_reasoning_unsupported"
  | "moonshot_option_unsupported"
  | "moonshot_auth_rejected"
  | "moonshot_rate_limited"
  | "moonshot_service_unavailable"
  | "moonshot_http_error"
  | "moonshot_network_error"
  | "moonshot_response_invalid"
  /**
   * The model generated, and what it generated was reasoning with no answer.
   *
   * A DISTINCT code from `moonshot_response_invalid`, for the reason
   * `lib/ai/textModelProviderError.ts` gives for splitting
   * `reasoning_only_response` off `empty_response`: the two are opposite claims
   * about the same payload. Kimi K3 runs at the vendor's `reasoning_effort`
   * default of "max" and the frozen K2.5 evidence
   * (`tests/fixtures/moonshot-kimi-k25-chat-completions.mts`) records
   * `reasoning_content` as the response field, so a turn that spends its whole
   * completion budget there is a shape this route must expect, not an
   * invalidity. Reporting it as "invalid" is the same misattribution the local
   * engine measured on gemma-4-12B: a full generation published as a defect.
   *
   * The reasoning itself still never reaches the answer channel. This code is
   * how the route says "the model reasoned and did not answer" without ever
   * being tempted to show the reasoning as the answer.
   */
  | "moonshot_reasoning_only_response"

export class MoonshotChatCompletionsError extends Error {
  readonly code: MoonshotChatCompletionsErrorCode
  readonly status: number | null

  constructor(
    code: MoonshotChatCompletionsErrorCode,
    detail: string,
    evidence: { readonly status?: number | null; readonly cause?: unknown } = {},
  ) {
    super(`${code}: ${detail}`)
    this.name = "MoonshotChatCompletionsError"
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

type MoonshotChatCompletionsRequestBody = {
  readonly model: typeof MOONSHOT_KIMI_K3_API_MODEL_ID
  readonly messages: readonly MoonshotChatWireMessage[]
  readonly max_completion_tokens?: number
  readonly stream?: true
  readonly stream_options?: { readonly include_usage: true }
}

type MoonshotChatCompletionsPayload = {
  readonly id?: string
  readonly model?: string
  readonly choices?: Array<{
    readonly message?: {
      readonly content?: string | Array<{ readonly type?: string; readonly text?: string }>
      /**
       * Typed `unknown`, not `string`: this route must be able to say "the wire
       * put something here that is not text" and refuse to treat it as
       * evidence the model reasoned. Declaring it `string` would let a wire
       * shape nobody verified satisfy the check by construction.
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
 * Executes the Product-ratified Moonshot Kimi K3 text route. It follows the
 * same runtime credential and outbound boundary as existing native providers:
 * this leaf reads the sidecar's MOONSHOT_API_KEY and sends the caller signal to
 * Codevalanche's remote_api door. It owns no retry, fallback, discovery, tool, or
 * reasoning-control policy.
 *
 * SCOPE: multi-turn transcripts are carried, single-turn prompts still work.
 * Kimi is stateless, so the whole conversation travels on every request. When
 * `prompt` is a TextModelMessage[], moonshotChatTranscript.ts maps it turn by
 * turn and an `assistant` turn stays `assistant` on the wire -- see that file
 * for the vendor quote authorizing the four roles. Fenced `agent_observations`
 * evidence carried as a `tool` message keeps its shipped shape and still maps
 * to `user`, so embedded instructions cannot outrank the current user message.
 *
 * REACHABILITY: as of this commit NO production caller hands this route an
 * assistant turn, so the capability below is correct on the wire but not yet
 * exercised by the product.
 * The text-generation surface that does reach this route sends a single
 * STRING, and the one producer
 * that genuinely holds a conversation -- the desktop agent loop -- both folds
 * assistant turns into fenced user text AND invokes with structured output,
 * which this route refuses. This is a capability waiting for a producer.
 *
 * `reasoning_content`, when the API returns it, is never displayed and never
 * claimed as preserved reasoning. V1 keeps that promise exactly — nothing on
 * this route puts it in `text`, in a delta, or in a diagnostic. It is READ for
 * one purpose only, which arrived after the original wording: deciding which
 * refusal an ANSWERLESS turn earns. Kimi K3 inherits the vendor's
 * `reasoning_effort` default of "max", so a turn that spends its whole budget
 * reasoning is a shape to expect; calling that "invalid" is the same
 * misattribution the local-engine path measured on gemma-4-12B and fixed with
 * a distinct typed cause. See `createMoonshotNoVisibleTextError`.
 */
export async function invokeMoonshotChatCompletionsTextModel(
  options: TextModelInvocationOptions,
  dependencies: MoonshotChatCompletionsRuntimeDependencies = {},
): Promise<TextModelInvocationResult> {
  assertMoonshotKimiK3TextInvocation(options)
  return runTextModelWithConnectionCredentials("moonshot", options, (signal) => invokeMoonshotInConnection({ ...options, signal }, dependencies))
}

async function invokeMoonshotInConnection(
  options: TextModelInvocationOptions,
  dependencies: MoonshotChatCompletionsRuntimeDependencies,
): Promise<TextModelInvocationResult> {
  assertMoonshotKimiK3TextInvocation(options)
  throwIfAborted(options.signal)

  const apiKey = readCodevalancheConnectionRunCredential("moonshot")
  if (!apiKey) {
    throw new MoonshotChatCompletionsError(
      "moonshot_api_key_missing",
      "MOONSHOT_API_KEY is missing. Add a Moonshot API key in Desktop settings.",
    )
  }

  // Built BEFORE the try: a transcript refusal must surface as itself, not be
  // relabelled `moonshot_network_error` by the catch below, and must happen
  // before any socket is opened.
  const requestBody = JSON.stringify(buildMoonshotKimiK3RequestBody(options))

  let response: Response
  assertCodevalancheConnectionRunCredentialsCurrent()
  try {
    response = await (dependencies.outboundFetch ?? moonshotOutboundFetch)(
      MOONSHOT_CHAT_COMPLETIONS_ENDPOINT,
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
    throw new MoonshotChatCompletionsError(
      "moonshot_network_error",
      "Moonshot request failed before a response was received.",
    )
  }

  if (!response.ok) {
    const error = createMoonshotHttpError(response.status)
    await response.body?.cancel().catch(() => undefined)
    throw error
  }

  try {
    if (options.onTextDelta) {
      // Tranche 4: the STREAMING path now reads its token counts through the
      // same capability SPI door as the buffered path. The shared SSE reader
      // hands this route the terminal usage envelope verbatim, so Moonshot's
      // own parser — not the generic OpenAI reader — decides what the wire
      // reported, on the completed stream AND on a partial-output failure.
      const identity = createMoonshotStreamedIdentityCheck()
      // Collected, never published: the only thing this route does with Kimi's
      // reasoning is decide which refusal an answerless turn earns. It is a
      // LOCAL accumulator rather than a field on the reader's result, because
      // OpenAI's own route spreads that result into its invocation result, and
      // a reasoning field there would become product-visible on every OpenAI
      // turn.
      let streamedReasoning = ""
      const result = await readOpenAiChatCompletionsStream(
        response,
        options,
        readMoonshotStreamUsage,
        identity.assert,
        (reasoning) => {
          streamedReasoning += reasoning
        },
      )
      if (!result.text.trim()) {
        throw createMoonshotNoVisibleTextError(streamedReasoning, "stream")
      }
      // Both diagnostics are now MEASURED on this path rather than hardcoded.
      // The identity one reports what the stream actually named: a chunk naming
      // a model other than kimi-k3 has already been refused by `identity.assert`
      // inside the reader, and a stream that named nothing leaves this false.
      return {
        text: result.text,
        usage: result.usage,
        diagnostics: buildMoonshotDiagnostics(options, {
          terminalModelVerified: identity.verified,
          cacheReadReported: result.usage.cacheReadInputTokens != null,
        }),
      }
    }

    const payload = await readMoonshotJsonResponse(response)
    assertMoonshotTerminalModel(payload.model)
    const text = extractMoonshotVisibleText(payload)
    if (!text.trim()) {
      throw createMoonshotNoVisibleTextError(extractMoonshotReasoningText(payload), "response")
    }
    // Token counts come from the capability SPI's parser, not from a
    // Moonshot-private reader. An unparseable or usage-less payload yields
    // "absent", which stays UNKNOWN below instead of collapsing to zero.
    const reportedUsage = parseCodevalancheProviderReportedUsage("moonshot", {
      modelId: options.modelId,
      payload,
    })
    const reported = reportedUsage.status === "reported" ? reportedUsage.usage : null
    return {
      text,
      usage: buildMoonshotUsage(payload, options, reported),
      diagnostics: buildMoonshotDiagnostics(options, {
        terminalModelVerified: typeof payload.model === "string",
        cacheReadReported: reported?.cacheReadInputTokens != null,
      }),
    }
  } catch (error) {
    if (isTextModelPartialOutputError(error)) {
      // The usage on this error was already built by `readMoonshotStreamUsage`
      // inside the stream reader, so it is Moonshot-labelled and door-read
      // before it ever gets here. Nothing left to relabel — and re-deriving it
      // from a generic reading is precisely what tranche 4 removed.
      throw new TextModelPartialOutputError({
        partialText: error.partialText,
        usage: error.usage,
        aborted: error.aborted,
        cause: error.cause,
      })
    }
    if (error instanceof MoonshotChatCompletionsError) throw error
    if (options.signal?.aborted) throwIfAborted(options.signal)
    throw new MoonshotChatCompletionsError(
      "moonshot_response_invalid",
      "Moonshot returned an invalid chat-completions response.",
      { cause: error },
    )
  }
}

function assertMoonshotKimiK3TextInvocation(options: TextModelInvocationOptions): void {
  if (options.modelId !== MOONSHOT_KIMI_K3_MODEL_ID) {
    throw new MoonshotChatCompletionsError(
      "moonshot_model_mismatch",
      `Model "${options.modelId}" is not the fixed Moonshot Kimi K3 route.`,
    )
  }
  if (!isTextModelTextPrompt(options.prompt)) {
    if (isTextModelMultipartPrompt(options.prompt)) {
      throw new MoonshotChatCompletionsError(
        "moonshot_multipart_unsupported",
        "The Codevalanche Moonshot route accepts text prompts only.",
      )
    }
    throw new MoonshotChatCompletionsError(
      "moonshot_option_unsupported",
      "The Codevalanche Moonshot route accepts text prompts only.",
    )
  }
  if (options.responseFormat === "json" || options.jsonSchema !== undefined) {
    throw new MoonshotChatCompletionsError(
      "moonshot_json_schema_unsupported",
      "The Codevalanche Moonshot route does not expose structured output.",
    )
  }
  // Kimi K3 documents reasoning_effort as low|high|max with a server default of
  // "max". Codevalanche's own six-level vocabulary has no attested mapping onto
  // those three, and inventing one would silently change how much the user pays
  // to think. V1 refuses the control and inherits the documented default.
  if (options.reasoningEffort !== undefined) {
    throw new MoonshotChatCompletionsError(
      "moonshot_reasoning_unsupported",
      "Codevalanche reasoning controls are not mapped for Moonshot Kimi K3; it runs at the vendor default reasoning effort.",
    )
  }
  if (options.onStructuredTextDelta !== undefined) {
    throw new MoonshotChatCompletionsError(
      "moonshot_option_unsupported",
      "The Codevalanche Moonshot route publishes plain text only.",
    )
  }
  if (options.maxOutputTokens !== undefined && (
    !Number.isSafeInteger(options.maxOutputTokens)
    || options.maxOutputTokens <= 0
    || options.maxOutputTokens > MOONSHOT_KIMI_K3_MAX_COMPLETION_TOKENS_CEILING
  )) {
    throw new MoonshotChatCompletionsError(
      "moonshot_option_unsupported",
      `max_completion_tokens must be an integer between 1 and ${MOONSHOT_KIMI_K3_MAX_COMPLETION_TOKENS_CEILING}.`,
    )
  }
  // `temperature` is deliberately NOT validated or refused here: Kimi K3 fixes
  // it at 1.0 and the vendor tells callers to omit it. Codevalanche's chat surface
  // always supplies one, so refusing would make the route unusable while
  // honoring it would be a fiction. It is dropped, and the drop is reported in
  // diagnostics rather than happening silently.
}

function buildMoonshotKimiK3RequestBody(
  options: TextModelInvocationOptions,
): MoonshotChatCompletionsRequestBody {
  return {
    model: MOONSHOT_KIMI_K3_API_MODEL_ID,
    messages: buildMoonshotKimiK3Transcript(options),
    // The vendor-documented ceiling parameter. Absent means the documented
    // server default (131072) applies; Codevalanche never sends a ceiling it was not
    // given.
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
 * before any socket exists, and they keep the Moonshot error vocabulary so the
 * caller sees one error family for this route.
 */
function buildMoonshotKimiK3Transcript(
  options: TextModelInvocationOptions,
): readonly MoonshotChatWireMessage[] {
  try {
    return buildMoonshotChatTranscript({
      systemInstruction: options.systemInstruction,
      prompt: options.prompt as Parameters<typeof buildMoonshotChatTranscript>[0]["prompt"],
    })
  } catch (error) {
    if (error instanceof MoonshotChatTranscriptError) {
      throw new MoonshotChatCompletionsError("moonshot_transcript_invalid", error.message, {
        cause: error,
      })
    }
    throw error
  }
}

function createMoonshotHttpError(status: number): MoonshotChatCompletionsError {
  if (status === 401 || status === 403) {
    return new MoonshotChatCompletionsError(
      "moonshot_auth_rejected",
      "Moonshot rejected the API credential. Update the Moonshot API key in Desktop settings.",
      { status },
    )
  }
  if (status === 429) {
    return new MoonshotChatCompletionsError(
      "moonshot_rate_limited",
      "Moonshot rate-limited the selected request. Retry it explicitly later.",
      { status },
    )
  }
  if (status >= 500) {
    return new MoonshotChatCompletionsError(
      "moonshot_service_unavailable",
      "Moonshot could not complete the selected request.",
      { status },
    )
  }
  return new MoonshotChatCompletionsError(
    "moonshot_http_error",
    `Moonshot rejected the selected request with HTTP ${status}.`,
    { status },
  )
}

async function readMoonshotJsonResponse(
  response: Response,
): Promise<MoonshotChatCompletionsPayload> {
  const raw = await response.text()
  if (!raw.trim()) {
    throw new MoonshotChatCompletionsError(
      "moonshot_response_invalid",
      "Moonshot returned an empty response.",
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(raw) as unknown
  } catch (error) {
    throw new MoonshotChatCompletionsError(
      "moonshot_response_invalid",
      "Moonshot returned malformed JSON.",
      { cause: error },
    )
  }
  if (!isRecord(payload)) {
    throw new MoonshotChatCompletionsError(
      "moonshot_response_invalid",
      "Moonshot returned an invalid response object.",
    )
  }
  return payload as MoonshotChatCompletionsPayload
}

function assertMoonshotTerminalModel(model: string | undefined): void {
  if (model === undefined) return
  if (model !== MOONSHOT_KIMI_K3_API_MODEL_ID) {
    throw new MoonshotChatCompletionsError(
      "moonshot_terminal_model_mismatch",
      `Moonshot terminal model "${model}" differs from selected model "${MOONSHOT_KIMI_K3_MODEL_ID}".`,
    )
  }
}

/**
 * The streaming half of the terminal-model check the buffered path has always
 * run — the identity residual the capability census recorded as open, and the
 * reason this route's streamed diagnostics said
 * `moonshotTerminalModelVerified: false` unconditionally.
 *
 * An OpenAI-shaped chunk carries `model`; the shared SSE reader received it and
 * threw it away, so a substituted model could answer a streamed turn and be
 * ledgered under the id Codevalanche selected. The reader now hands the value to
 * this check, which applies EXACTLY the same rule as the buffered branch:
 * a model that is not kimi-k3 is refused, never relabelled.
 *
 * `verified` is deliberately a MEASUREMENT, not a default. It flips only when
 * the wire actually named the selected model. A stream that named nothing —
 * which is what happens if Moonshot's K3 dialect turns out to omit the field
 * the K2.5 evidence documents — leaves it false and the diagnostic says
 * unverified. There is no branch here in which an unchecked stream reads as
 * checked.
 */
function createMoonshotStreamedIdentityCheck(): {
  readonly assert: (model: string | undefined) => void
  readonly verified: boolean
} {
  let verified = false
  return {
    assert(model: string | undefined) {
      assertMoonshotTerminalModel(model)
      if (typeof model === "string") verified = true
    },
    get verified() {
      return verified
    },
  }
}

function extractMoonshotVisibleText(payload: MoonshotChatCompletionsPayload): string {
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
 * Nothing here flows into `text`, into a delta, or into a diagnostic, so the
 * V1 promise above — Codevalanche never displays Kimi's reasoning and never claims
 * to have preserved it — survives this addition intact. What changes is only
 * that the route can now tell a silent provider apart from a thinking one.
 */
function extractMoonshotReasoningText(payload: MoonshotChatCompletionsPayload): string {
  const reasoning = payload.choices?.[0]?.message?.reasoning_content
  return typeof reasoning === "string" ? reasoning : ""
}

/**
 * The single decision both paths make when a turn produced no answer.
 *
 * `trim()` is the fail-closed direction, copied from the local-engine
 * precedent rather than re-derived: the reasoning-only code ASSERTS the model
 * reasoned, whitespace cannot substantiate that assertion, so blank reasoning
 * falls back to the weaker but still-true invalid-response code. There is no
 * branch here in which an empty turn is returned to the caller as an answer —
 * both outcomes are refusals, and which one is thrown is a statement about
 * what the wire actually carried.
 */
function createMoonshotNoVisibleTextError(
  reasoningText: string,
  surface: "response" | "stream",
): MoonshotChatCompletionsError {
  if (reasoningText.trim()) {
    return new MoonshotChatCompletionsError(
      "moonshot_reasoning_only_response",
      `Moonshot ${surface} carried reasoning but no answer text; Kimi spent the turn thinking and produced nothing to show.`,
    )
  }
  return new MoonshotChatCompletionsError(
    "moonshot_response_invalid",
    `Moonshot ${surface} did not include visible text output.`,
  )
}

/**
 * Everything `buildMoonshotUsage` is allowed to read off a wire envelope
 * directly: the response id, and nothing else.
 *
 * It is deliberately NOT `MoonshotChatCompletionsPayload`. Two envelopes reach
 * this builder — the buffered JSON body, which carries `model` and `choices`,
 * and the streaming TERMINAL envelope, which structurally carries neither. The
 * streaming call site used to bridge that gap with `payload as
 * MoonshotChatCompletionsPayload`, which was harmless while only `id` was read
 * but licensed a future edit to reach for `model`/`choices` off a value that
 * never has them, with the compiler silent. Narrowing the parameter turns that
 * misuse into a compile error instead of a runtime `undefined`.
 *
 * Terminal-model identity is therefore NOT read here. It travels on its own
 * typed channel — `assertMoonshotTerminalModel`, driven directly by the
 * buffered payload or by the shared reader's terminal-model assertion.
 */
type MoonshotResponseIdentityEnvelope = {
  readonly id?: string
}

/**
 * Moonshot reuses the OpenAI chat-completions wire shape, not its identity:
 * the ledger must record the provider that was actually billed. Reading the
 * counts through Moonshot's own capability SPI rather than the shared OpenAI
 * reader is what lets the documented `cached_tokens` field survive. Cache
 * CREATION has no documented field, so it stays unknown.
 *
 * Pricing stays here, outside the SPI: the parser contract reports raw counts
 * and owns no cost.
 */
function buildMoonshotUsage(
  payload: MoonshotResponseIdentityEnvelope,
  options: TextModelInvocationOptions,
  reported: CodevalancheProviderReportedUsage | null,
): TextModelUsage {
  return buildTextModelUsage({
    provider: "moonshot",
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
 * The STREAMING half of this family's kernel migration (tranche 4; the
 * buffered half shipped in tranche 1).
 *
 * The shared SSE reader calls this with the terminal usage envelope exactly as
 * the wire spelled it, so the counts come from Moonshot's own SPI parser and
 * not from the generic OpenAI reader. That is what lets `cached_tokens`
 * survive a streamed turn — the reason the census recorded this path as
 * unmigrated — and it is the same door, with the same absent-is-unknown
 * reading, that the buffered path uses two branches up.
 *
 * It replaces `relabelMoonshotUsage`, which could only rewrite a usage row the
 * generic reader had already built: it stamped the right provider onto the
 * wrong reading, and had to null out the cache field it never got to see.
 */
function readMoonshotStreamUsage(
  payload: OpenAiChatCompletionsUsageEnvelope,
  options: TextModelInvocationOptions,
): TextModelUsage {
  const parsed = parseCodevalancheProviderReportedUsage("moonshot", {
    modelId: options.modelId,
    payload,
  })
  // No cast. The terminal envelope satisfies the identity shape the builder
  // asks for, and it must not be widened into the buffered payload type: this
  // value has no `model` and no `choices`, and the compiler now says so.
  return buildMoonshotUsage(
    payload,
    options,
    parsed.status === "reported" ? parsed.usage : null,
  )
}

/**
 * Facts about what this exact call did and did not verify. Codevalanche drops the
 * caller's `temperature` because Kimi K3 fixes it at 1.0 and documents that it
 * must be omitted; saying so here keeps that from being a silent behavior.
 */
function buildMoonshotDiagnostics(
  options: TextModelInvocationOptions,
  observed: {
    readonly terminalModelVerified: boolean
    readonly cacheReadReported: boolean
  },
): Record<string, unknown> {
  return {
    moonshotTemperatureDropped: options.temperature !== undefined,
    moonshotTerminalModelVerified: observed.terminalModelVerified,
    moonshotCacheReadReported: observed.cacheReadReported,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
