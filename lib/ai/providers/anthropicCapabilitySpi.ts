/**
 * Anthropic's implementation of the provider capability SPI — the `anthropic`
 * (BYOK) driver's migration onto the kernel (tranche 5; Moonshot was tranche 1,
 * Gemini 2, Grok 3, Z.ai 4).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `anthropicRuntime.ts`.
 *
 * Capability declarations are explicit positives only and are byte-identical
 * to the legacy catalog row this SPI shadows (pinned by "a migrated family's
 * SPI and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): chat, streaming (the
 * canonical transport attests SSE with `supportsStreaming: true`), and
 * tool_use. No JSON mode, no vision, no reasoning-effort control is declared —
 * widening a declaration during a migration would be a silent product change.
 *
 * This parser surfaces the RAW reported counts and leaves accounting semantics
 * to the accounting layer. The exclusive-summation question (Anthropic's
 * `input_tokens` counts only the uncached remainder) is a TRANSPORT
 * declaration, made with vendor evidence in `resolveDefaultAnthropicTransport`
 * — never a parser inference from bucket presence. See
 * `textModelCacheAccounting.ts` for the arbitration and the vendor statement.
 *
 * The `anthropic-cli` driver (Claude Code subscription) is a SEPARATE
 * registered driver with its own runtime and usage door
 * (`normalizeCodevalancheAgentWorkerReportedUsage`); it is NOT migrated by this SPI.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shape Anthropic documents on the Messages API
 * (`https://api.anthropic.com/v1/messages`) — the ORIGIN of the wire shape
 * Anthropic-compatible third parties mimic. The response object carries `id`
 * and a `usage` record with `input_tokens`/`output_tokens`;
 * `cache_read_input_tokens` and `cache_creation_input_tokens` are the
 * documented cache buckets, reported BESIDE `input_tokens`. There is no
 * `total_tokens` field in this shape, so `totalTokens` stays unknown here; the
 * accounting layer derives a total only when it can.
 */
type AnthropicUsagePayload = {
  readonly id?: unknown
  readonly usage?: {
    readonly input_tokens?: unknown
    readonly output_tokens?: unknown
    readonly cache_read_input_tokens?: unknown
    readonly cache_creation_input_tokens?: unknown
  }
}

/**
 * A payload with no `usage` record at all is absent — response identity alone
 * is not usage. Absent fields stay null (UNKNOWN), never zero: the vendor
 * statement in `textModelCacheAccounting.ts` ratifies the exclusive SUM, but
 * it does not ratify treating a MISSING bucket as zero, so an unreported
 * bucket is surfaced as null and the accounting layer refuses to build a sum
 * with an unknown summand. The pre-kernel reader read only
 * `input_tokens`/`output_tokens` and dropped the documented cache buckets on
 * the floor; this parser surfaces them raw.
 */
function parseAnthropicReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as AnthropicUsagePayload
  const usage = payload.usage
  if (!isRecord(usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens: normalizeCodevalancheProviderTokenCount(usage.input_tokens),
      outputTokens: normalizeCodevalancheProviderTokenCount(usage.output_tokens),
      cacheReadInputTokens:
        normalizeCodevalancheProviderTokenCount(usage.cache_read_input_tokens),
      cacheCreationInputTokens:
        normalizeCodevalancheProviderTokenCount(usage.cache_creation_input_tokens),
      providerRequestId: readNonEmptyString(payload.id),
    }),
  }
}

export const ANTHROPIC_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "anthropic",
  declaredCapabilities: [
    // Catalog terms — pinned byte-identical to the row this SPI shadows.
    "chat",
    "streaming",
    "tool_use",
    // NOT `vision`, and the reason is a measured product fact rather than a
    // gap. Settings advertised a `vision` chip on Opus 4.8 and Opus 4.7 and
    // `92ba60f14` correctly dropped it when the chips were gated on this
    // kernel. The tempting follow-up — "the models really do read images, so
    // declare it" — is about the MODEL. This declaration is read by
    // `supportsNativeMultipartInput`, which decides whether Codevalanche may SEND
    // one, and Codevalanche's Anthropic text transport refuses:
    // `assertAnthropicTextPrompt` in `anthropicRuntime.ts` throws
    // `anthropic_multipart_unsupported` on any multipart prompt. Declaring
    // `vision` here would make the composer offer an attachment and the agent
    // loop accept it, and the request would then die in the transport. A
    // missing chip is a smaller defect than a loop that attempts work the
    // transport rejects. The capability is per-TRANSPORT inside this family and
    // the kernel is per-family; that mismatch, not the declaration, is the
    // thing to fix.
  ],
  parseUsage: (input) => parseAnthropicReportedUsage({ payload: input.payload }),
  /**
   * Anthropic is THE family that makes a per-family declaration necessary
   * instead of a global assumption: a cache write costs MORE than a regular
   * input token here, so the otherwise-tempting reading "an unknown cache
   * write can be treated as zero, the rest as regular input" is not an upper
   * bound on this family — it is an under-estimate.
   *
   * The declared value is the WORST case, 2x, not the 1.25x that gets quoted:
   * the multiplier depends on the cache TTL the request asked for, and
   * `cache_creation_input_tokens` is a single number that does not say which
   * TTL produced it. Declaring 1.25 would be a claim the payload cannot
   * support. Either way the value is above 1, so the ledger refuses to price a
   * half-known Anthropic split — which is the correct answer, not a gap.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
