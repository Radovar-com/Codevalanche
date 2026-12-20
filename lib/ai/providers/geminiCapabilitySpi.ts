/**
 * Gemini's implementation of the provider capability SPI — the second family
 * migrated onto the kernel (tranche 2; Moonshot was tranche 1).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, credentials and pricing stay in
 * `nativeTextModels.ts` / `geminiUsage.ts`.
 *
 * Capability declarations are explicit positives only and are byte-identical
 * to the legacy catalog row this SPI shadows (pinned by "a migrated family's
 * SPI and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): chat, streaming, JSON mode
 * (responseJsonSchema), vision (multipart image input) and model discovery
 * (the `gemini_models` discovery mode). `reasoning_effort` is deliberately
 * NOT declared here even though the runtime maps some efforts onto
 * thinkingConfig — the catalog row does not declare it, and widening a
 * declaration during a migration would be a silent product change; recorded
 * as a residual in the census instead.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * The usage shape the Gemini API and the @google/genai SDK report on
 * `GenerateContentResponse`, and the shape the streaming snapshot in
 * `geminiUsage.ts` accumulates (`responseId` + latest `usageMetadata`).
 *
 * `promptTokenCount`/`candidatesTokenCount` are the documented spellings;
 * `inputTokenCount`/`outputTokenCount` are the alternate spellings the
 * pre-kernel reader already accepted, kept so the migration does not silently
 * drop a payload the old path reported. `cachedContentTokenCount` (cache
 * read; documented as a SUBSET of `promptTokenCount`, i.e. inclusive
 * accounting) and `thoughtsTokenCount` (reasoning output) are documented
 * fields the pre-kernel reader dropped on the floor.
 */
type GeminiUsagePayload = {
  readonly responseId?: unknown
  readonly id?: unknown
  readonly usageMetadata?: {
    readonly promptTokenCount?: unknown
    readonly inputTokenCount?: unknown
    readonly candidatesTokenCount?: unknown
    readonly outputTokenCount?: unknown
    readonly totalTokenCount?: unknown
    readonly cachedContentTokenCount?: unknown
    readonly thoughtsTokenCount?: unknown
  }
}

/**
 * Cache CREATION has no documented Gemini field (explicit context caching is
 * billed through a separate API surface), so it stays unknown rather than
 * becoming 0. A payload with no `usageMetadata` record at all is absent —
 * response identity alone is not usage.
 */
function parseGeminiReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as GeminiUsagePayload
  const usage = payload.usageMetadata
  if (!isRecord(usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens:
        normalizeCodevalancheProviderTokenCount(usage.promptTokenCount)
        ?? normalizeCodevalancheProviderTokenCount(usage.inputTokenCount),
      outputTokens:
        normalizeCodevalancheProviderTokenCount(usage.candidatesTokenCount)
        ?? normalizeCodevalancheProviderTokenCount(usage.outputTokenCount),
      totalTokens: normalizeCodevalancheProviderTokenCount(usage.totalTokenCount),
      cacheReadInputTokens: normalizeCodevalancheProviderTokenCount(usage.cachedContentTokenCount),
      reasoningOutputTokens: normalizeCodevalancheProviderTokenCount(usage.thoughtsTokenCount),
      // See GEMINI_REPORTED_TOTAL_SCOPE below for why this family's total is
      // allowed to exceed input + output.
      reportedTotalScope: GEMINI_REPORTED_TOTAL_SCOPE,
      providerRequestId:
        readNonEmptyString(payload.responseId) ?? readNonEmptyString(payload.id),
    }),
  }
}

/**
 * Gemini is the ONE family whose reported total legitimately exceeds
 * input + output, so it is the one family declared `"open"`.
 *
 * The vendored SDK typings say it verbatim
 * (`node_modules/@google/genai/dist/genai.d.ts`, `totalTokenCount`):
 *
 *   "The total number of tokens for the entire request. This is the sum of
 *    `prompt_token_count`, `candidates_token_count`,
 *    `tool_use_prompt_token_count`, and `thoughts_token_count`."
 *
 * Two of those four summands sit OUTSIDE what this parser maps to
 * input/output: `thoughtsTokenCount` becomes `reasoningOutputTokens` (a
 * sibling of the candidates count, not a subset of it — unlike every
 * OpenAI-shaped family, where the reasoning count is nested inside the
 * completion count and Codevalanche already validates it as a subset fail-closed in
 * native structured-event adapters), and `toolUsePromptTokenCount` is not read at all.
 *
 * So on any thinking turn `totalTokenCount > promptTokenCount +
 * candidatesTokenCount` BY CONSTRUCTION. Judging this family by the closed rule
 * would refuse the total of every thinking turn and report a correct provider
 * as self-contradicting — which is why the scope is a declared per-family fact
 * and not a global constant.
 */
const GEMINI_REPORTED_TOTAL_SCOPE = "open" as const

export const GEMINI_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "gemini",
  declaredCapabilities: [
    // Catalog terms — pinned byte-identical to the row this SPI shadows.
    "chat",
    "streaming",
    "json_mode",
    "vision",
    "model_discovery",
    // Kernel-only terms, each backed by code in this repo.
    //
    // `native_structured_output`: `buildGeminiStructuredOutputConfig` emits
    // `responseJsonSchema` (`nativeTextModels.ts`), so the decoder is bound by
    // the schema and not merely told to answer in JSON.
    "native_structured_output",
    // NOT `native_structured_output_large_schema`, and this is the row that
    // proves the two terms had to be separate: the agent-loop full-file write
    // union is rejected here with HTTP 400 "too many states for serving", so
    // Gemini stays on JSON mode with post-hoc validation for that request while
    // keeping native decoding for the small diff schema.
    //
    // `native_token_counting`: `countGeminiTokens` calls `ai.models.countTokens`
    // on the real API. It is the only family whose `countTokens` is not the
    // `Math.ceil(text.length / 4)` estimate that `baseProvider`, `grok.ts` and
    // `moonshot.ts` install — which is what makes this a capability rather than
    // a shared default.
    "native_token_counting",
    // Both Gemini reasoning mechanisms, because the family really has two and a
    // single boolean could not have said so. `resolveGeminiThinkingConfig`
    // (`geminiThinking.ts`) emits `thinkingLevel` for `/^gemini-3(?:\.|-)/` and
    // `thinkingBudget` otherwise. The per-MODEL choice between them is made by
    // the capability profile, which may only ever pick one the family declared.
    "reasoning_thinking_budget",
    "reasoning_thinking_level",
  ],
  parseUsage: (input) => parseGeminiReportedUsage({ payload: input.payload }),
  reportedTotalScope: GEMINI_REPORTED_TOTAL_SCOPE,
  /**
   * Cache WRITE tokens are billed at the STANDARD input price — no premium
   * tier — so `maxRateMultipleOfInput` is 1.
   *
   * This matters more here than anywhere else: the Gemini wire shape has no
   * cache-creation field at all (see the parser above), so EVERY Gemini turn
   * that reports a cache hit reaches the ledger with cache-read known and
   * cache-write unknown. Without this declaration the ledger refused to price
   * exactly those turns, which made a turn cost LESS confidently the more the
   * provider told it.
   *
   * Corroboration for the absence of a premium tier: the Gemini API's own
   * billing-factor list at
   * https://ai.google.dev/gemini-api/docs/generate-content/caching enumerates
   * "Cache token count", "Storage duration" and "Other factors: Other charges
   * apply, such as for non-cached input tokens and output tokens" — three
   * factors, none a cache-write premium — and Google's published Gemini
   * pricing tables carry exactly two input columns (input, cached input),
   * where Anthropic's carry separate "5m Cache Writes"/"1h Cache Writes"
   * columns.
   *
   * SCOPE, stated so the bound is not read wider than it is: this declares the
   * per-TOKEN rate only. Google's EXPLICIT context caching also charges for
   * storage by the hour, which is not a token tier and which Codevalanche's pricing
   * snapshot has never modelled. So a turn priced off this declaration bounds
   * the token charges of that turn, not a Gemini bill that also includes cache
   * storage. That gap predates this declaration and is not closed by it.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}
