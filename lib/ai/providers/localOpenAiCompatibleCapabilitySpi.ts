/**
 * The LOCAL OpenAI-compatible families' implementation of the provider
 * capability SPI: `lmstudio` (tranche 9) and `openai-compatible-local`
 * (tranche 10). Both are migrated; there is no unmigrated arm behind this
 * module any more.
 *
 * ONE module for ONE wire shape, two declarations. LM Studio and the generic
 * localhost server are distinct catalog drivers with distinct capability rows,
 * but Codevalanche drives both over the same `/v1/chat/completions` endpoint with
 * the same request builder and the same reader, so giving them two copies of a
 * parser would be two places to fix the day one of them diverges. What is
 * per-family — the declaration — is per-family here; what is per-wire is
 * shared, once.
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else.
 *
 * ACCOUNTING — read this before adding a bucket.
 *
 * These endpoints SPEAK OpenAI's wire and are NOT OpenAI. `lmstudio` is LM
 * Studio; `openai-compatible-local` is, by its own catalog note, a "generic
 * localhost server compatible with the OpenAI chat/models APIs" — vLLM,
 * llama.cpp's server, an inference proxy, anything the user points Codevalanche at.
 * A third party mimicking a vendor's wire SHAPE never inherits that vendor's
 * accounting STATEMENT. That is not a stylistic preference: inferring
 * EXCLUSIVE cache accounting from the mere presence of cache buckets measured
 * 2x input and 2x cost on a full-cache-hit Z.ai turn, silently, into the usage
 * ledger (the 2026-08-06 Z.ai review amendment).
 *
 * So: this parser reports RAW counts and declares NO accounting semantics. No
 * vendor statement exists for "whatever server is listening on 127.0.0.1", and
 * in its absence the non-inflating reading is the only defensible one —
 * `buildTextModelUsage`'s INCLUSIVE default, under which a cache bucket would
 * sit beside the input and never be added to it.
 *
 * Cache and reasoning breakdowns are deliberately NOT read, and this is a
 * decision rather than an omission, for two independent reasons:
 *
 *   1. Publishing a cache-READ bucket with no cache-WRITE bucket flips
 *      `resolveAiUsageCacheCostDerivability` from `all_regular_upper_bound` (a
 *      priced estimate) to `unavailable` — the turn silently loses its cost.
 *      moonshot, gemini and grok already ship that regression; openai's
 *      tranche measured it and declined to extend it, and neither does this
 *      one. It wants ONE cross-family fix, not five.
 *   2. Even if that were fixed, an arbitrary local server's `cached_tokens`
 *      has no documented relationship to its `prompt_tokens`. There is nobody
 *      to ask. The kernel's answer to "nobody stated it" is to keep the
 *      non-inflating reading and leave the bucket unknown.
 *
 * Local inference is free, so the ledger prices these turns at 0 either way —
 * which is exactly why a wrong reading here would be cheap to miss and is
 * pinned instead.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"
import { isRecord } from "../../isRecord.ts"

/**
 * The usage record an OpenAI-compatible chat/completions endpoint reports.
 *
 * The parser is handed `{ usage }` — the usage record in its own nesting —
 * rather than a whole response body, because the local transport must decide
 * BETWEEN two nestings (`record.usage` and `choices[0].usage`, both of which
 * real servers emit) and must do so across streamed frames, where the two
 * arrive in different frames and the last of each wins. That selection is a
 * stream-accumulation concern owned by the transport; what the wire SHAPE
 * means once selected is this parser's concern, and it is identical for both
 * nestings and both paths. One parser, one reading, every path.
 *
 * The `input_tokens`/`output_tokens` alternates are kept because the
 * pre-kernel reader accepted them: the migration may not silently drop a
 * payload the old path reported.
 */
type LocalOpenAiCompatibleUsagePayload = {
  readonly usage?: {
    readonly prompt_tokens?: unknown
    readonly completion_tokens?: unknown
    readonly input_tokens?: unknown
    readonly output_tokens?: unknown
    readonly total_tokens?: unknown
  }
}

function parseLocalOpenAiCompatibleReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const usage = (input.payload as LocalOpenAiCompatibleUsagePayload).usage
  if (!isRecord(usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      // Normalized ONCE per count, exactly as the pre-kernel reader did: a
      // present-but-invalid canonical field stays unknown instead of falling
      // through to the alternate spelling and reporting a number the server
      // did not put in the field Codevalanche asked for.
      inputTokens: normalizeCodevalancheProviderTokenCount(usage.prompt_tokens ?? usage.input_tokens),
      outputTokens: normalizeCodevalancheProviderTokenCount(
        usage.completion_tokens ?? usage.output_tokens,
      ),
      totalTokens: normalizeCodevalancheProviderTokenCount(usage.total_tokens),
      // No cache bucket, no reasoning bucket, no identity: see the module
      // comment. Response identity is read by the transport OUTSIDE this door,
      // because identity survives a turn that reported no token and usage
      // absence must not take it down with it.
    }),
  }
}

/**
 * LM Studio. Declares exactly its catalog row (pinned by "a migrated family's
 * SPI and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`). `tool_use` is NOT declared
 * even though LM Studio's server advertises tool calling, because the catalog
 * row never declared it and widening a declaration mid-migration would be a
 * silent product change — an owner/product question, recorded as a residual.
 */
export const LMSTUDIO_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "lmstudio",
  // Catalog terms only. `json_mode` is declared and `native_structured_output`
  // is NOT, which is the clearest illustration of why the two had to be
  // different tokens: LM Studio's server accepts a JSON response mode, but
  // nothing in this repo binds its decoder to a schema, and reading the five
  // `json_mode` declarations as native structured output would have handed the
  // agent-loop write contract to three families that cannot honour it.
  declaredCapabilities: ["chat", "streaming", "json_mode", "model_discovery"],
  parseUsage: (input) => parseLocalOpenAiCompatibleReportedUsage({ payload: input.payload }),
  /** UNKNOWN: no vendor rate card. See CODEVALANCHE_LOCAL_CAPABILITY_SPI. */
}

/**
 * The generic localhost server. Declares exactly its catalog row, which
 * differs from LM Studio's by ONE token — `tool_use` — and that difference is
 * the reason the two families keep two declarations over one shared wire. It
 * is also the identity `llama-server` books its tokens under: llama-server is
 * a self-managed ENGINE reached over this same wire, not a user-selectable
 * catalog provider, so it has no driver id of its own (see
 * `LOCAL_PROVIDER_USAGE_DRIVER_IDS` in
 * `lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts`).
 *
 * The accounting note at the top of this module applies with the most force
 * here: this driver points at whatever the user configured on localhost. There
 * is no vendor, so there is no vendor statement, so nothing about cache
 * accounting may be inferred from the shape of what comes back.
 */
export const OPENAI_COMPATIBLE_LOCAL_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "openai-compatible-local",
  // Catalog terms only, and here the reason is the one stated above the module:
  // this driver points at whatever the user configured on localhost. A
  // kernel-only term declared here would be a promise about a server this repo
  // has never seen. `tool_use` predates the kernel and stays as the catalog row
  // has it; `native_tool_calling` — the term that actually gates behaviour — is
  // declared by nobody, including this driver.
  declaredCapabilities: ["chat", "streaming", "json_mode", "tool_use", "model_discovery"],
  parseUsage: (input) => parseLocalOpenAiCompatibleReportedUsage({ payload: input.payload }),
  /**
   * UNKNOWN — and emphatically NOT OpenAI's declaration. This driver speaks
   * OpenAI's wire shape to an arbitrary endpoint the user points it at. Wire
   * shape is not a rate card: whoever is behind that URL has its own billing,
   * or none. Inheriting `openai`'s 1.25x here would be exactly the
   * "third party mimicking a vendor's format" mistake.
   */
}

