/**
 * Meta's implementation of the provider capability SPI.
 *
 * Browser-safe on purpose, like every SPI beside it: it imports the kernel
 * (which imports no Node built-in) and nothing else, so the same declaration
 * answers both the runtime and a Studio surface. Transport, credentials and
 * pricing stay in `metaChatCompletionsRuntime.ts`.
 *
 * Capability declarations are explicit positives only and match what
 * dev.meta.ai attests for the shipped Muse Spark chat route: text chat and
 * streaming. No JSON mode, no tools, no vision and no reasoning-effort control
 * is declared, so the kernel denies all four. Muse Spark DOES reason — the
 * protocol page states it "always reasons" — but Meta publishes no
 * `reasoning_effort` control for it, so there is nothing for Codevalanche's
 * six-level vocabulary to map onto and no mechanism is declared.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shape an OpenAI-compatible Chat Completions endpoint reports.
 *
 * Meta's protocol page states the endpoint is OpenAI-compatible and tells
 * callers to "point the OpenAI SDK at the base URL and keep the rest of your
 * code", but it does not publish the `usage` object field by field. Both count
 * spellings are therefore read, exactly as the Moonshot SPI reads both: a
 * payload the generic OpenAI reader would have understood must not become
 * unreported merely because this family parses it itself.
 *
 * CACHE READ is read from both the OpenAI nested spelling
 * (`prompt_tokens_details.cached_tokens`) and the flat one (`cached_tokens`).
 * Meta bills cached input separately ($0.15/1M vs $1.25/1M on the standard
 * tier), so the count exists somewhere on the wire; which spelling carries it
 * is UNVERIFIED against a live response, and reading both is the reading that
 * cannot silently lose it.
 *
 * CACHE CREATION has no documented Meta field and no separate cache-write
 * price, so it stays unknown rather than becoming 0.
 */
type MetaUsagePayload = {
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

function parseMetaReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as MetaUsagePayload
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

export const META_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "meta",
  declaredCapabilities: ["chat", "streaming"],
  parseUsage: (input) => parseMetaReportedUsage({ payload: input.payload }),
  /**
   * `reportedTotalScope` is left at the kernel's default `"closed"`, the same
   * reading DeepSeek takes for the same reason: Meta publishes no statement
   * about whether its reported `total_tokens` covers anything beyond input plus
   * output, so the stricter rule applies and a contradiction surfaces instead
   * of being silently accepted.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
