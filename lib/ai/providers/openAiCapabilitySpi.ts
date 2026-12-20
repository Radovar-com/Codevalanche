/**
 * OpenAI's implementation of the provider capability SPI — the `openai` (BYOK)
 * driver's migration onto the kernel (tranche 7; Moonshot was tranche 1, Gemini
 * 2, Grok 3, Z.ai 4, Anthropic 5, the Claude CLI 6).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `nativeTextModels.ts` / `openAiStreaming.ts`.
 *
 * Capability declarations are explicit positives only and are byte-identical to
 * the legacy catalog row this SPI shadows (pinned by "a migrated family's SPI
 * and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): chat, streaming, json_mode,
 * tool_use, vision, model_discovery, reasoning_effort. Widening or narrowing a
 * declaration during a migration would be a silent product change.
 *
 * ACCOUNTING — read this before touching the cache bucket.
 *
 * This parser reports RAW counts and states no accounting semantics. It reads
 * OpenAI's documented cache-read bucket, and `extractOpenAiUsage` deliberately
 * does NOT publish it yet. The bucket is available AT THE DOOR so a future
 * cross-family slice can turn it on everywhere at once; publishing it from this
 * tranche alone would be a silent product regression, measured:
 * `resolveAiUsageCacheCostDerivability` prices only a split it fully knows, and
 * OpenAI's wire has NO cache-write field, so a read-only split flips the
 * ledger from `all_regular_upper_bound` (a priced estimate) to `unavailable`.
 * The same half-known split already ships for moonshot, gemini and grok — the
 * hole is theirs too, and it wants one fix, not four.
 *
 * When it IS published, the reading must stay INCLUSIVE
 * (`buildTextModelUsage`'s default): the reported input counter already
 * contains the cached tokens, so the bucket sits beside the input and is never
 * added to it. That is the NON-INFLATING reading, taken without a vendor
 * statement in hand on purpose — the Z.ai incident of the 2026-08-06 review
 * amendment was caused by
 * inferring EXCLUSIVE accounting from the mere presence of cache buckets, and
 * measured 2x input and 2x cost on a full-cache-hit turn. A third party
 * mimicking a wire shape never inherits that vendor's accounting statement.
 *
 * NOT read here, on purpose: `completion_tokens_details.reasoning_tokens` /
 * `output_tokens_details.reasoning_tokens`. `extractOpenAiUsage` is shared with
 * OpenAI-COMPATIBLE families that have not migrated — Moonshot's streaming path
 * still borrows `readOpenAiChatCompletionsStream` (census §4 item 4) — and
 * those families relabel the result afterwards. `relabelMoonshotUsage` nulls
 * `cacheReadInputTokens` explicitly, so surfacing the cache bucket cannot leak
 * into a Moonshot turn; it does NOT null `reasoningOutputTokens`, so reading
 * reasoning counts here WOULD leak an OpenAI-shaped breakdown onto a Moonshot
 * streaming turn while Moonshot's own SPI (its buffered path) reports none —
 * reintroducing exactly the buffered-vs-streamed divergence the review
 * amendment R3 was opened to close. Reasoning counts wait until the shared
 * reader is family-routed. Residual, not an oversight.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shapes the two shipped OpenAI endpoints emit.
 *
 * - Chat Completions (`/v1/chat/completions`): `usage.prompt_tokens`,
 *   `usage.completion_tokens`, `usage.total_tokens`, with the cache hit count
 *   nested under `usage.prompt_tokens_details.cached_tokens`.
 * - Responses (`/v1/responses`): `usage.input_tokens`, `usage.output_tokens`,
 *   `usage.total_tokens`, with the cache hit count nested under
 *   `usage.input_tokens_details.cached_tokens`.
 *
 * Both are modelled by ONE parser because Codevalanche routes both through one
 * reader (`extractOpenAiUsage`), and the alternate spellings the pre-kernel
 * reader accepted are kept so the migration cannot silently drop a payload the
 * old path reported.
 */
type OpenAiUsagePayload = {
  readonly id?: unknown
  readonly response_id?: unknown
  readonly usage?: {
    readonly prompt_tokens?: unknown
    readonly completion_tokens?: unknown
    readonly input_tokens?: unknown
    readonly output_tokens?: unknown
    readonly total_tokens?: unknown
    readonly prompt_tokens_details?: { readonly cached_tokens?: unknown }
    readonly input_tokens_details?: { readonly cached_tokens?: unknown }
  }
}

/**
 * A payload with no `usage` record at all is absent — response identity alone
 * is not usage. The count precedence is the pre-kernel reader's, verbatim:
 * `prompt_tokens ?? input_tokens` is normalized ONCE, so a present-but-invalid
 * canonical field stays unknown instead of silently falling through to the
 * alternate spelling.
 */
export function parseOpenAiReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as OpenAiUsagePayload
  const usage = payload.usage
  if (!isRecord(usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens: normalizeCodevalancheProviderTokenCount(usage.prompt_tokens ?? usage.input_tokens),
      outputTokens: normalizeCodevalancheProviderTokenCount(
        usage.completion_tokens ?? usage.output_tokens,
      ),
      totalTokens: normalizeCodevalancheProviderTokenCount(usage.total_tokens),
      // Cache READ is documented on both endpoints, under the endpoint's own
      // nesting. Cache CREATION has no OpenAI field at all, so it stays
      // unknown rather than becoming 0.
      cacheReadInputTokens: normalizeCodevalancheProviderTokenCount(
        usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens,
      ),
      providerRequestId: readNonEmptyString(payload.id) ?? readNonEmptyString(payload.response_id),
    }),
  }
}

export const OPENAI_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "openai",
  declaredCapabilities: [
    // Catalog terms — pinned byte-identical to the row this SPI shadows.
    "chat",
    "streaming",
    "json_mode",
    "tool_use",
    "vision",
    "model_discovery",
    "reasoning_effort",
    // Kernel-only terms. Each one is here because THIS repo already exercises
    // it against OpenAI, not because the vendor's marketing page lists it.
    //
    // `native_structured_output`: `buildOpenAiRequestBody` and
    // `buildOpenAiResponsesRequestBody` (`nativeTextModels.ts`) both emit
    // `response_format: { type: "json_schema", json_schema: { name, schema,
    // strict } }` from `resolveOpenAiJsonSchemaForModel`. The decoder is bound
    // by the schema; that is the difference from `json_mode`, which four other
    // families also declare and which constrains nothing but the syntax.
    "native_structured_output",
    // `native_structured_output_large_schema`: the agent-loop full-file write
    // contract is a large union, and OpenAI is the only family it compiles on —
    // Gemini answers HTTP 400 "too many states for serving" and is held to the
    // small diff schema. Declared here, denied there, which is exactly what
    // `shouldUseNativeAgentLoopJsonSchema` needs to keep answering per mode.
    "native_structured_output_large_schema",
    // `single_string_file_payload`: because the strict schema above constrains
    // the `content` string itself, OpenAI is the one family that receives a
    // whole file as one escaped JSON string. Every other family receives
    // `contentLines[]`, which is the ABSENT reading of this term.
    "single_string_file_payload",
    // `reasoning_effort_openai`: `resolveOpenAiReasoningEffort` maps Codevalanche's
    // effort vocabulary onto the OpenAI `reasoning_effort` request field and
    // throws `openai_reasoning_effort_unsupported` on a value the field does
    // not take. The generic `reasoning_effort` above says a control exists;
    // this one names the wire field the request actually carries.
    "reasoning_effort_openai",
  ],
  parseUsage: (input) => parseOpenAiReportedUsage({ payload: input.payload }),
  /**
   * OpenAI is the family that kills the tempting shortcut "only Anthropic
   * charges a cache-write premium". It charges one too, from the GPT-5.6
   * family onward, at the same 1.25x.
   *
   * The declaration is per FAMILY, and this family's answer differs per MODEL
   * (no fee before GPT-5.6, 1.25x after), so the declared value is the worst
   * case across the family: 1.25. Being above 1, it means a half-known OpenAI
   * split stays unpriceable — which is correct, because Codevalanche cannot tell
   * from the ledger event alone which side of the GPT-5.6 line the model sits
   * on. A per-model declaration would be the way to recover the older models;
   * that is a strictly larger change and is not smuggled in here.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
