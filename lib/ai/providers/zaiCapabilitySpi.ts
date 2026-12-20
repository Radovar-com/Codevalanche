/**
 * Z.ai's implementation of the provider capability SPI — the `zai` driver's
 * migration onto the kernel (tranche 4; Moonshot was tranche 1, Gemini 2,
 * Grok 3).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `zaiTextModelRuntime.ts` / the shared `anthropicRuntime.ts`.
 *
 * Capability declarations are explicit positives only and are byte-identical
 * to the legacy catalog row this SPI shadows (pinned by "a migrated family's
 * SPI and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): chat, JSON mode and
 * reasoning-effort control (`zaiModelReasoningContract.ts` maps Codevalanche's
 * efforts onto the model-specific `thinking`/`reasoning_effort` body fields).
 * `streaming` is deliberately NOT declared: the catalog row does not declare
 * it and the shipped route stays buffered until native SSE is attested
 * (`supportsStreaming` is never set on the Z.ai transport). Widening a
 * declaration during a migration would be a silent product change.
 *
 * The `zai-plan` driver (Z.ai Coding Plan subscription) is a SEPARATE
 * registered driver with its own catalog row and its own runtime
 * (`zcodeSubscriptionRuntime.ts`); it is NOT migrated by this SPI and keeps
 * answering from the legacy catalog — recorded as a residual in the census.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shape Z.ai serves on its Anthropic-compatible endpoint
 * (`https://api.z.ai/api/anthropic/v1/messages`, Anthropic Messages shape —
 * the same shape the shared `anthropicRuntime.ts` posts to and reads). The
 * Messages response object carries `id` and a `usage` record with
 * `input_tokens`/`output_tokens`; `cache_read_input_tokens` and
 * `cache_creation_input_tokens` are the shape's cache buckets.
 *
 * CACHE SEMANTICS FOR Z.AI ARE INCLUSIVE, AND THIS PARSER DOES NOT DECIDE THEM.
 * Sharing Anthropic's wire SHAPE does not transfer Anthropic's accounting
 * STATEMENT. The vendor sentence that ratifies exclusive summation
 * ("Total input tokens in a request is the summation of `input_tokens`,
 * `cache_creation_input_tokens`, and `cache_read_input_tokens`") is Anthropic's
 * own; no equivalent Z.ai statement exists, and Z.ai's published counter is
 * inclusive. Assuming otherwise measured a 2x over-report of billed input and
 * cost on a full-cache-hit turn, and it hid itself, because under exclusive the
 * subset invariant compares the sum against its own parts and can never fire.
 * The semantics is therefore DECLARED by the transport — Z.ai declares nothing
 * and so gets the non-inflating `inclusive` default (`zaiTextModelRuntime.ts`)
 * — and this parser only reports the buckets raw.
 *
 * There is no `total_tokens` field in this shape, so `totalTokens` stays
 * unknown here; the accounting layer derives a total only when it can.
 */
type ZaiUsagePayload = {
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
 * is not usage. Absent fields stay null (UNKNOWN), never zero: the pre-kernel
 * reader read only `input_tokens`/`output_tokens` and dropped the cache buckets
 * on the floor; this parser surfaces them raw and leaves the summation question
 * to the accounting layer, which reads Z.ai as inclusive (see above).
 */
export function parseZaiReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as ZaiUsagePayload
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

export const ZAI_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "zai",
  declaredCapabilities: [
    // Catalog terms — pinned byte-identical to the row this SPI shadows.
    "chat",
    "json_mode",
    "reasoning_effort",
    // `reasoning_effort_zai`: `buildCodevalancheZaiReasoningBody` in
    // `zaiModelReasoningContract.ts` turns Codevalanche's effort vocabulary into the
    // Z.ai body (`thinking: {type,budget_tokens}` plus `reasoning_effort`), and
    // throws `zai_reasoning_effort_unsupported` for an effort the model does not
    // take. `CODEVALANCHE_ZAI_MODEL_CAPABILITIES` enumerates those efforts per GLM
    // model. The generic `reasoning_effort` above says a control exists; this
    // names which one, which is what the capability profile has to answer.
    "reasoning_effort_zai",
    //
    // NOT `tool_use`, despite Settings having advertised a `tools` chip on
    // GLM-5.2 and GLM-5-Turbo until `92ba60f14` gated the chips. Two independent
    // reasons, either of which is sufficient. (1) Evidence: nothing in this repo
    // emits `tools`/`tool_choice` to Z.ai — `zaiTextModelRuntime.ts` contains no
    // tool field at all — so the claim would rest entirely on a vendor page, and
    // this vocabulary is populated from behaviour the repo exercises. (2) Reach:
    // `tool_use` is a CATALOG term, welded to the `zai` row in
    // `lib/desktop/codevalancheDesktopProviderCatalog.ts` by per-family pins, and
    // that file is another lane's write-set. Restoring the two chips is a
    // one-token edit there PLUS an exerciser here, and it is recorded as a
    // touchpoint rather than performed halfway.
  ],
  parseUsage: (input) => parseZaiReportedUsage({ payload: input.payload }),
  /**
   * UNKNOWN, on purpose. Z.ai's context-caching guide
   * (https://docs.z.ai/guides/capabilities/cache, read 2026-08-06) states only
   * the cache-HIT side — "Cache hit tokens: Billed at discounted prices
   * (usually 50% of standard price)" — and its worked example bills new
   * content plus cache hits plus output with no write term. An example with no
   * write line is not a statement that writes are free, and the vendor's own
   * "usually" makes even the hit rate approximate, so nothing is declared.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
