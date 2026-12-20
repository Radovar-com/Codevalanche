/**
 * Grok's implementation of the provider capability SPI — the Grok/xAI family's
 * migration onto the kernel (tranche 3; Moonshot was tranche 1).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `grokResponsesRuntime.ts`.
 *
 * Capability declarations are explicit positives only and are byte-identical
 * to the legacy catalog row this SPI shadows (pinned by "a migrated family's
 * SPI and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): text chat and streaming.
 * grok-4.5 DOCUMENTS function calling, structured outputs, image input and
 * reasoning, but Codevalanche's shipped route consumes none of them
 * (`grokResponsesRuntime.ts` refuses each with a named code), the catalog row
 * declares none, and widening a declaration during a migration would be a
 * silent product change — so none is declared and the kernel denies all four.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shape xAI documents on the terminal `response` object of
 * POST /v1/responses (buffered body, and the `response.completed` event's
 * payload on the SSE path — one shape, so one parser covers both).
 *
 * `input_tokens`/`output_tokens`/`total_tokens` are the documented top-level
 * counts; the nested breakdowns `input_tokens_details.cached_tokens` (cache
 * read, a SUBSET of `input_tokens`, i.e. inclusive accounting) and
 * `output_tokens_details.reasoning_tokens` (reasoning output) are the
 * documented detail spellings the pre-kernel reader already surfaced.
 * `id` is the documented response identity; `response_id` is the alternate
 * spelling the pre-kernel reader also accepted, kept so the migration cannot
 * silently drop an identity the old path reported.
 */
type GrokUsagePayload = {
  readonly id?: unknown
  readonly response_id?: unknown
  readonly usage?: {
    readonly input_tokens?: unknown
    readonly output_tokens?: unknown
    readonly total_tokens?: unknown
    readonly input_tokens_details?: { readonly cached_tokens?: unknown }
    readonly output_tokens_details?: { readonly reasoning_tokens?: unknown }
  }
}

/**
 * Cache READ is documented and read from the nested breakdown. Cache CREATION
 * has no documented xAI field, so it stays unknown rather than becoming 0. A
 * payload with no `usage` record at all is absent — response identity alone is
 * not usage.
 */
function parseGrokReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as GrokUsagePayload
  const usage = payload.usage
  if (!isRecord(usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens: normalizeCodevalancheProviderTokenCount(usage.input_tokens),
      outputTokens: normalizeCodevalancheProviderTokenCount(usage.output_tokens),
      totalTokens: normalizeCodevalancheProviderTokenCount(usage.total_tokens),
      cacheReadInputTokens:
        normalizeCodevalancheProviderTokenCount(usage.input_tokens_details?.cached_tokens),
      reasoningOutputTokens:
        normalizeCodevalancheProviderTokenCount(usage.output_tokens_details?.reasoning_tokens),
      providerRequestId:
        readNonEmptyString(payload.id) ?? readNonEmptyString(payload.response_id),
    }),
  }
}

export const GROK_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "grok",
  // Catalog terms only, and for this family the refusal is not a judgement
  // call — the runtime says so out loud. `grokResponsesRuntime.ts` throws
  // `grok_json_schema_unsupported` when a response format or schema is present,
  // `grok_multipart_unsupported` on an image part, and
  // `grok_reasoning_unsupported` on any reasoning effort. Every kernel-only term
  // is therefore denied by a line of production code, not by silence.
  declaredCapabilities: ["chat", "streaming"],
  parseUsage: (input) => parseGrokReportedUsage({ payload: input.payload }),
  /**
   * UNKNOWN, on purpose. xAI's published model pricing carries exactly three
   * token columns — "Input / 1M tokens", "Cached input / 1M tokens" and
   * "Output / 1M tokens" (https://docs.x.ai/docs/models, read 2026-08-06) —
   * and no vendor SENTENCE about what writing to the cache costs was found.
   * A missing column is an absence of evidence, not a statement that writes
   * are free, so this family declares nothing and the ledger keeps refusing to
   * price a half-known Grok split.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
