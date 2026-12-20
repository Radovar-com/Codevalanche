/**
 * Moonshot's implementation of the provider capability SPI — the first family
 * migrated onto the kernel.
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `moonshotChatCompletionsRuntime.ts`.
 *
 * Capability declarations are explicit positives only and match what
 * platform.kimi.ai attests for the shipped Kimi K3 route: text chat and
 * streaming. No JSON mode, no tools, no vision, no reasoning-effort control is
 * declared, so the kernel denies all four.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shape Moonshot documents on `/v1/chat/completions`. `cached_tokens`
 * is Moonshot's own spelling; the nested `prompt_tokens_details.cached_tokens`
 * is the OpenAI-compatible spelling the same endpoint also emits.
 *
 * `input_tokens`/`output_tokens` are the alternate count spellings the reader
 * this family's STREAMING path used before tranche 4 (`extractOpenAiUsage`
 * read `prompt_tokens ?? input_tokens` and `completion_tokens ??
 * output_tokens`). They are kept so migrating that path cannot silently drop a
 * payload the old path reported — the same rule tranche 2 applied to Gemini's
 * `inputTokenCount` and tranche 3 to Grok's `response_id`.
 */
type MoonshotUsagePayload = {
  readonly id?: unknown
  readonly usage?: {
    readonly prompt_tokens?: unknown
    readonly input_tokens?: unknown
    readonly completion_tokens?: unknown
    readonly output_tokens?: unknown
    readonly total_tokens?: unknown
    readonly cached_tokens?: unknown
    readonly prompt_tokens_details?: { readonly cached_tokens?: unknown }
  }
}

/**
 * Cache READ is documented and read from either spelling. Cache CREATION has
 * no documented Moonshot field, so it stays unknown rather than becoming 0.
 */
function parseMoonshotReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as MoonshotUsagePayload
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
      cacheReadInputTokens:
        normalizeCodevalancheProviderTokenCount(usage.cached_tokens)
        ?? normalizeCodevalancheProviderTokenCount(usage.prompt_tokens_details?.cached_tokens),
      providerRequestId: readNonEmptyString(payload.id),
    }),
  }
}

export const MOONSHOT_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "moonshot",
  // Catalog terms only, refused by the runtime rather than by omission:
  // `moonshotChatCompletionsRuntime.ts` throws `moonshot_json_schema_unsupported`
  // for any response format or schema and `moonshot_option_unsupported` for a
  // non-text prompt, and its own comment records that Kimi's three-level
  // `reasoning_effort` has no attested mapping onto Codevalanche's six-level
  // vocabulary — so no mechanism is declared either.
  declaredCapabilities: ["chat", "streaming"],
  parseUsage: (input) => parseMoonshotReportedUsage({ payload: input.payload }),
  /**
   * UNKNOWN, on purpose — and this family shows why the vocabulary needs an
   * `unknown` arm rather than a default number. Moonshot's context caching is
   * documented with a separate cache-CREATION charge and a cache-STORAGE
   * charge, plus a per-CALL fee on a cache hit; a per-call fee is not
   * expressible as a multiple of a per-token input rate at all. The pricing
   * page (https://platform.kimi.ai/docs/pricing/caching) could not be
   * retrieved to quote on 2026-08-06, so no number is asserted here.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
