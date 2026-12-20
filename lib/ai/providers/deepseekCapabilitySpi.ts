/**
 * DeepSeek's implementation of the provider capability SPI.
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `deepseekChatCompletionsRuntime.ts`. This mirrors `moonshotCapabilitySpi.ts`,
 * the first family migrated onto the kernel.
 *
 * Capability declarations are explicit positives only. `chat` and `streaming`
 * are what the shipped route implements; `json_mode` and `model_discovery`
 * appear on DeepSeek's DESKTOP CATALOG row and are deliberately NOT declared
 * here, because this route implements neither and the kernel's rule is that an
 * undeclared capability is denied. That is a real, intentional divergence from
 * the catalog row and it is called out in the touchpoints, not smuggled: the
 * catalog is the source being migrated away from, and a declaration that
 * flattered the route would be the claimant supplying its own evidence.
 *
 * ---------------------------------------------------------------------------
 * THE WIRE-SPELLING RULE THIS FILE EXISTS TO GET RIGHT.
 *
 * A provider defect has already shipped in this codebase because a wire field
 * differed from the expectation only by SPELLING while every test passed — the
 * tests asserted against the shape the author imagined rather than the bytes
 * the vendor sends. DeepSeek is the highest-risk family in the repo for exactly
 * that, because it speaks the OpenAI dialect for the counts everyone checks and
 * its OWN dialect for the cache counts nobody checks:
 *
 *   OpenAI spelling  : usage.prompt_tokens_details.cached_tokens
 *   DeepSeek spelling: usage.prompt_cache_hit_tokens
 *
 * A parser that read only the OpenAI spelling would report cache reads as
 * ABSENT on every DeepSeek turn. Absent is the safe direction (unknown, never
 * zero — kernel law 2), so that defect would never crash and never be noticed;
 * it would just quietly under-describe every cached turn forever. Every field
 * below is therefore read in BOTH spellings, with the DeepSeek one first, and
 * the fallback chain is `??` so a real reported 0 is preserved rather than
 * skipped by a falsy check.
 *
 * Honest status: these spellings are transcribed from DeepSeek's published API
 * documentation and are `attested`, not `verified` — this repo carries no
 * captured DeepSeek payload to diff against, and no live call was made in this
 * lane. `tests/ai-provider-deepseek-runtime.test.mts` pins BOTH spellings so
 * whichever one the wire really uses is parsed, and pins that an unrecognised
 * shape degrades to absent rather than to zero. Capturing a real payload into
 * `tests/fixtures/` is the recorded follow-up that would upgrade this to
 * verified.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage envelope DeepSeek documents on `/chat/completions`.
 *
 * Every field is `unknown` rather than `number`: declaring them numeric would
 * let a wire shape nobody verified satisfy the parser by construction, which is
 * the same reason `moonshotChatCompletionsRuntime.ts` types `reasoning_content`
 * as `unknown`. `normalizeCodevalancheProviderTokenCount` is the only thing that
 * decides a value is a usable count.
 */
type DeepSeekUsagePayload = {
  readonly id?: unknown
  readonly usage?: {
    readonly prompt_tokens?: unknown
    readonly input_tokens?: unknown
    readonly completion_tokens?: unknown
    readonly output_tokens?: unknown
    readonly total_tokens?: unknown
    /** DeepSeek's own cache-READ spelling. */
    readonly prompt_cache_hit_tokens?: unknown
    /** DeepSeek's cache-MISS count. Read, and deliberately not published — see below. */
    readonly prompt_cache_miss_tokens?: unknown
    /** The OpenAI-compatible cache-READ spelling the same endpoint also emits. */
    readonly prompt_tokens_details?: { readonly cached_tokens?: unknown }
    /** Hidden reasoning tokens, inside `completion_tokens`. thinking mode only. */
    readonly completion_tokens_details?: { readonly reasoning_tokens?: unknown }
  }
}

/**
 * Cache READ is documented and read from either spelling.
 *
 * Cache CREATION stays UNKNOWN, and the reasoning matters because there is a
 * tempting wrong answer sitting right next to it. DeepSeek reports
 * `prompt_cache_miss_tokens`, and a miss is what CAUSES a write, so it looks
 * like the cache-creation count. It is not: it is the count of prompt tokens
 * that were not served from cache, which includes tokens that were never
 * cacheable at all. Publishing it as `cacheCreationInputTokens` would put a
 * number Codevalanche invented into a billing field. It is left null.
 *
 * `reportedTotalScope` is left at the kernel's default `"closed"`, which is the
 * correct reading here rather than an omission: DeepSeek's cache counts
 * PARTITION `prompt_tokens` (`hit + miss == prompt`), so they are not extra
 * summands and `total_tokens` really is `prompt_tokens + completion_tokens`.
 * The same is true of `reasoning_tokens`, which sits inside
 * `completion_tokens`. Rule 4 therefore judges this family correctly by the
 * strict arithmetic, and a payload whose own numbers disagree is REFUSED rather
 * than quietly re-derived.
 */
export function parseDeepSeekReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as DeepSeekUsagePayload
  const usage = payload.usage
  if (!isRecord(usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens:
        normalizeCodevalancheProviderTokenCount(usage.prompt_tokens)
        ?? normalizeCodevalancheProviderTokenCount(usage.input_tokens),
      outputTokens:
        normalizeCodevalancheProviderTokenCount(usage.completion_tokens)
        ?? normalizeCodevalancheProviderTokenCount(usage.output_tokens),
      totalTokens: normalizeCodevalancheProviderTokenCount(usage.total_tokens),
      // DeepSeek's spelling FIRST, the OpenAI-compatible one as the fallback.
      // `??` and not `||`, so a genuinely reported 0 survives.
      cacheReadInputTokens:
        normalizeCodevalancheProviderTokenCount(usage.prompt_cache_hit_tokens)
        ?? normalizeCodevalancheProviderTokenCount(usage.prompt_tokens_details?.cached_tokens),
      reasoningOutputTokens:
        normalizeCodevalancheProviderTokenCount(usage.completion_tokens_details?.reasoning_tokens),
      providerRequestId: readNonEmptyString(payload.id),
    }),
  }
}

export const DEEPSEEK_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "deepseek",
  // Explicit positives only. The runtime REFUSES the rest by throwing a typed
  // cause rather than by omission: `deepseek_json_schema_unsupported` for any
  // response format or schema, `deepseek_tool_calling_unsupported` for tools,
  // `deepseek_multipart_unsupported` for a non-text prompt.
  declaredCapabilities: ["chat", "streaming"],
  parseUsage: (input) => parseDeepSeekReportedUsage({ payload: input.payload }),
  /**
   * UNKNOWN, following the Moonshot precedent exactly rather than guessing.
   *
   * DeepSeek's context caching is automatic and its pricing page distinguishes
   * a cache-hit input rate from a cache-miss input rate, which SUGGESTS writes
   * carry no separate charge (a multiple of 0, which would be declarable and
   * useful). That page could not be retrieved to quote in this lane, and the
   * kernel requires a verbatim vendor sentence plus a retrieval date before a
   * multiple may be declared — a declaration without one "is a guess wearing a
   * type". Unknown is the fail-closed reading, so it is the correct place to stop.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
