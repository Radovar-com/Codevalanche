/**
 * The shared cache-accounting contract every provider must satisfy BEFORE its
 * usage reaches the ledger.
 *
 * Providers disagree about what their "input tokens" number means:
 *
 * - INCLUSIVE (OpenAI, Codex, Moonshot, xAI, Gemini): the reported input count
 *   ALREADY contains cache reads and cache writes. Adding them again would
 *   double-count.
 * - EXCLUSIVE (Anthropic, and therefore the Claude CLI): `input_tokens` counts
 *   only the uncached remainder; `cache_read_input_tokens` and
 *   `cache_creation_input_tokens` are reported alongside it and must be added
 *   to obtain the real total input.
 *
 * Codevalanche normalizes both onto one meaning so the ledger never has to know
 * which provider it is reading:
 *
 *   inputTokens             = regular + cache-read + cache-creation
 *   cacheReadInputTokens    ⊆ inputTokens
 *   cacheCreationInputTokens ⊆ inputTokens
 *   regularInputTokens      = inputTokens − cache-read − cache-creation
 *   totalTokens             = inputTokens + outputTokens
 *
 * `null` means UNKNOWN and stays `null` on every published field. It is never
 * rewritten to 0, because a measured zero and an unreported value are different
 * claims and the ledger prices them differently.
 *
 * EVIDENCE — exclusive summation (Anthropic Messages API):
 *   "Total input tokens in a request is the summation of `input_tokens`,
 *    `cache_creation_input_tokens`, and `cache_read_input_tokens`."
 * The same reference declares both cache fields non-optional, carrying 0 when
 * caching was not used. That vendor statement is what ratifies the sum.
 *
 * It does NOT ratify treating a MISSING bucket as zero. Codevalanche's producer for
 * this shape is the Claude Code CLI's stream-json `result.usage`, not the API
 * response object, and the CLI publishes no schema guaranteeing those fields
 * are always emitted. So an absent bucket is unknown, and any result that
 * depends on it (the input total, and therefore the turn total) becomes
 * unavailable rather than a sum that quietly assumed zero. An adapter whose
 * producer DOES guarantee "absent = zero" must pass an explicit 0.
 *
 * ARBITRATION — Codex cache creation:
 *   - cache READ is a proven subset when the native structured harness event
 *     declares `cached_input_tokens`; the adapter validates it against input.
 *   - cache WRITE has no such proof. No vendor statement says whether
 *     `cache_write_input_tokens` sits inside `input_tokens` or beside it, and
 *     Codevalanche's own app-server path already refuses to fabricate one when it is
 *     unreported.
 * Fail-closed reading: Codex stays INCLUSIVE (proven for read) and its write
 * count is never added to the input. If that assumption is ever wrong — i.e.
 * write is really additive — a cache-heavy turn makes the subsets exceed the
 * input and the invariant below THROWS, surfacing the bad assumption instead of
 * silently mis-pricing it.
 */

export type TextModelCacheAccountingSemantics = "inclusive" | "exclusive"

export class TextModelCacheAccountingError extends Error {
  readonly code = "text_model_cache_accounting_invariant_violated"
  readonly evidence: {
    readonly inputTokens: number
    readonly cacheReadInputTokens: number | null
    readonly cacheCreationInputTokens: number | null
  }

  constructor(evidence: TextModelCacheAccountingError["evidence"]) {
    super(
      `text_model_cache_accounting_invariant_violated: cache-read (${
        evidence.cacheReadInputTokens ?? "unknown"
      }) + cache-creation (${
        evidence.cacheCreationInputTokens ?? "unknown"
      }) exceeds total input (${evidence.inputTokens}).`,
    )
    this.name = "TextModelCacheAccountingError"
    this.evidence = evidence
  }
}

export type NormalizedTextModelCacheAccounting = {
  /** Real total input: regular + cache-read + cache-creation. */
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  /** inputTokens + outputTokens, or the provider total when either is unknown. */
  readonly totalTokens: number | null
  readonly cacheReadInputTokens: number | null
  readonly cacheCreationInputTokens: number | null
  /** Derived, never provider-reported: inputTokens minus both cache subsets. */
  readonly regularInputTokens: number | null
}

/**
 * Normalize one provider's raw token counts onto the shared contract.
 *
 * Fail-closed: if the cache subsets cannot fit inside the total input, the
 * numbers contradict each other and no correct cost can be derived from them,
 * so this throws instead of silently clamping. Clamping is what would let a
 * mis-parsed provider payload become a plausible-looking bill.
 */
export function normalizeTextModelCacheAccounting(input: {
  readonly semantics: TextModelCacheAccountingSemantics
  /** The provider's own input number, read verbatim. */
  readonly reportedInputTokens: number | null
  readonly outputTokens: number | null
  /** The provider's own total, used only when input or output is unknown. */
  readonly reportedTotalTokens?: number | null
  /**
   * What the family declares its reported total covers. See
   * `judgeReportedTotalTokens`: a total this scope proves impossible is
   * REFUSED here rather than quietly replaced by the derived sum.
   */
  readonly reportedTotalScope?: ReportedTotalScope
  readonly cacheReadInputTokens?: number | null
  readonly cacheCreationInputTokens?: number | null
}): NormalizedTextModelCacheAccounting {
  const cacheReadInputTokens = normalizeCount(input.cacheReadInputTokens)
  const cacheCreationInputTokens = normalizeCount(input.cacheCreationInputTokens)
  const reportedInputTokens = normalizeCount(input.reportedInputTokens)
  const outputTokens = normalizeCount(input.outputTokens)
  const reportedTotalTokens = normalizeCount(input.reportedTotalTokens)

  // On an exclusive provider the cache components sit OUTSIDE the reported
  // input, so the real total is their SUM — and a sum with an unknown summand
  // is unknown. An unreported bucket therefore makes the input total
  // unavailable; it is never silently taken as zero. Only an adapter whose
  // producer guarantees "absent = zero" may pass an explicit 0 here.
  const exclusiveSummandUnknown = input.semantics === "exclusive"
    && (cacheReadInputTokens === null || cacheCreationInputTokens === null)
  const inputTokens = reportedInputTokens === null
    ? null
    : input.semantics === "exclusive"
      ? exclusiveSummandUnknown
        ? null
        : reportedInputTokens + cacheReadInputTokens! + cacheCreationInputTokens!
      : reportedInputTokens

  if (inputTokens !== null) {
    const claimedSubset = (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0)
    if (claimedSubset > inputTokens) {
      throw new TextModelCacheAccountingError({
        inputTokens,
        cacheReadInputTokens,
        cacheCreationInputTokens,
      })
    }
  }

  // RULE 4, applied HERE so it governs every family that reaches this contract
  // rather than only the one seam that used to call the judge itself.
  //
  // Scoped to INCLUSIVE semantics on purpose, for the same reason an exclusive
  // provider's total is never used as a fallback below: that total is computed
  // from its EXCLUSIVE input, so comparing it against this contract's inclusive
  // `inputTokens` (regular + cache-read + cache-creation) would manufacture a
  // contradiction out of a correct provider — a cache-heavy Anthropic turn
  // would be refused on every request. An exclusive total is already discarded,
  // so it needs no verdict.
  const reportedTotal = input.semantics === "inclusive"
    ? judgeReportedTotalTokens({
      inputTokens,
      outputTokens,
      reportedTotalTokens,
      scope: input.reportedTotalScope,
    })
    : null

  return {
    inputTokens,
    outputTokens,
    // The contract defines the total. An exclusive provider's own total is
    // computed from its exclusive input, so it means something else entirely
    // and is never a fallback: when the derived sum is unavailable there, the
    // total is unavailable too. Only an inclusive provider's total already
    // speaks the contract's language and may stand in.
    //
    // A REFUSED total short-circuits the derivation. Deriving input + output
    // here is exactly the quiet correction rule 4 exists to prevent: it would
    // publish a plausible number and destroy the evidence that the provider's
    // own arithmetic disagreed with itself.
    totalTokens: reportedTotal?.status === "refused"
      ? null
      : inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : input.semantics === "exclusive"
          ? null
          : reportedTotalTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    // On an exclusive provider the regular remainder IS what the provider
    // reported, so it stays known even when a cache bucket is missing and the
    // total is not. On an inclusive provider it can only be derived by
    // subtracting both subsets, so an unknown subset makes it unknown too —
    // subtracting an assumed zero would publish a remainder nobody measured.
    regularInputTokens: input.semantics === "exclusive"
      ? reportedInputTokens
      : inputTokens === null
          || cacheReadInputTokens === null
          || cacheCreationInputTokens === null
        ? null
        : inputTokens - cacheReadInputTokens - cacheCreationInputTokens,
  }
}

/**
 * RULE 4 — a reported total that its own parts prove IMPOSSIBLE is DROPPED:
 * neither believed nor quietly corrected.
 *
 * The rule is not invented here. It is `parseCodevalancheLocalReportedUsage`'s
 * fourth count rule (`lib/ai/providers/codevalancheLocalCapabilitySpi.ts`), lifted
 * into the shared accounting contract so ONE reading governs every family
 * instead of each seam growing its own. Three answers are available to a total
 * its own parts refute, and Codevalanche takes the third:
 *
 *   - believe the reported total  -> publishes a number its own parts refute;
 *   - overwrite it with the sum   -> a QUIET CORRECTION that hides a provider
 *                                    whose arithmetic does not add up, which is
 *                                    exactly what `normalizeTextModelCacheAccounting`
 *                                    below used to do by preferring the derived sum;
 *   - publish UNKNOWN             -> the only honest reading, and the same
 *                                    fail-closed direction as this module's
 *                                    subset invariant, which refuses rather
 *                                    than clamps.
 *
 * WHAT COUNTS AS A CONTRADICTION IS A PER-FAMILY FACT, NOT A GLOBAL ONE.
 * "Total ≠ input + output" is NOT universally a contradiction, and treating it
 * as one would be a defect rather than a tightening. It depends on whether the
 * family's total is CLOSED over the parts Codevalanche models:
 *
 *   - `"closed"` — the reported total covers exactly input + output. Every
 *     OpenAI-shaped family is closed (`total_tokens = prompt + completion`,
 *     with any reasoning count nested INSIDE the completion count), and so is
 *     the managed local engine, whose terminal frame publishes three counts and
 *     nothing else. Here any deviation in EITHER direction is impossible.
 *
 *   - `"open"` — the reported total legitimately covers summands Codevalanche does
 *     not model, so a total that EXCEEDS input + output is expected rather than
 *     suspect. Gemini is the measured case. Its vendored SDK typings
 *     (`node_modules/@google/genai/dist/genai.d.ts`, `UsageMetadata.totalTokenCount`)
 *     state it verbatim:
 *       "The total number of tokens for the entire request. This is the sum of
 *        `prompt_token_count`, `candidates_token_count`,
 *        `tool_use_prompt_token_count`, and `thoughts_token_count`."
 *     `thoughtsTokenCount` (reasoning) and `toolUsePromptTokenCount` are
 *     summands BESIDE `candidatesTokenCount`, not inside it, and Codevalanche's
 *     Gemini parser maps thoughts to `reasoningOutputTokens` and does not read
 *     tool-use prompt tokens at all. So on any thinking turn the reported total
 *     exceeds input + output by construction. A blanket refusal would discard
 *     the total of EVERY Gemini thinking turn and call a correct provider
 *     broken — the opposite of surfacing a real upstream fault.
 *
 * On an open family only a total BELOW the parts it is known to contain is
 * arithmetically impossible, and only that is refused.
 *
 * A contradiction is also only DETECTABLE when both parts and the total are
 * known. Where the sum cannot be derived there is nothing to contradict, so the
 * reported total is returned untouched — absence of proof is not a refutation.
 *
 * WHY THIS RETURNS A VERDICT AND NOT A NUMBER. `normalizeTextModelCacheAccounting`
 * below publishes `inputTokens + outputTokens` whenever BOTH parts are known,
 * and consults the reported total only as a stand-in when one of them is not.
 * So a caller that merely blanks a refused total before calling it gets the
 * derived sum straight back — the refusal reinstated as the very quiet
 * correction it was meant to prevent. "Nothing was reported, derive freely" and
 * "a total was reported and REFUSED, publish unknown" must stay distinguishable,
 * which one nullable number cannot express. That is why `unreported` and
 * `refused` are separate arms here and separate arms on
 * `CodevalancheProviderReportedUsage.reportedTotalTokensStatus`.
 */
export type ReportedTotalScope =
  /** The reported total covers exactly input + output. Any deviation refutes it. */
  | "closed"
  /**
   * The reported total legitimately covers summands Codevalanche does not model, so
   * only a total BELOW the known parts is impossible.
   */
  | "open"

export type ReportedTotalTokensVerdict =
  /** No total was reported at all. The caller may derive one freely. */
  | { readonly status: "unreported"; readonly totalTokens: null }
  /** No contradiction is detectable; `totalTokens` may be used as reported. */
  | { readonly status: "accepted"; readonly totalTokens: number }
  /** The reported total is refuted by its own parts. The total is UNKNOWN. */
  | { readonly status: "refused"; readonly totalTokens: null }

export function judgeReportedTotalTokens(input: {
  readonly inputTokens: number | null | undefined
  readonly outputTokens: number | null | undefined
  readonly reportedTotalTokens: number | null | undefined
  /**
   * The family's declared total scope. Defaults to the STRICTER reading: a
   * family that has not declared itself open is judged closed, so a new family
   * fails toward surfacing a contradiction (loudly wrong, and visible) rather
   * than toward silently accepting one.
   */
  readonly scope?: ReportedTotalScope
}): ReportedTotalTokensVerdict {
  const inputTokens = normalizeCount(input.inputTokens)
  const outputTokens = normalizeCount(input.outputTokens)
  const reportedTotalTokens = normalizeCount(input.reportedTotalTokens)
  if (reportedTotalTokens === null) {
    return { status: "unreported", totalTokens: null }
  }
  // No derivable sum to compare against: there is nothing to contradict.
  if (inputTokens === null || outputTokens === null) {
    return { status: "accepted", totalTokens: reportedTotalTokens }
  }
  const parts = inputTokens + outputTokens
  const possible = (input.scope ?? "closed") === "open"
    ? reportedTotalTokens >= parts
    : reportedTotalTokens === parts
  return possible
    ? { status: "accepted", totalTokens: reportedTotalTokens }
    : { status: "refused", totalTokens: null }
}

function normalizeCount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null
}
