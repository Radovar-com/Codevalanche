/**
 * Codevalanche Local's implementation of the provider capability SPI — the
 * `creator-local` driver's migration onto the kernel (tranche 8; Moonshot was
 * tranche 1, Gemini 2, Grok 3, Z.ai 4, Anthropic 5, the Claude CLI 6, OpenAI 7).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else. Transport, engine lifecycle and diagnostics stay
 * in `lib/desktop/codevalancheDesktopLocalAi*`.
 *
 * Capability declarations are explicit positives only and are byte-identical to
 * the legacy catalog row this SPI shadows (pinned by "a migrated family's SPI
 * and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): chat, streaming,
 * model_discovery. Widening or narrowing a declaration during a migration
 * would be a silent product change.
 *
 * WIRE SHAPE — this family is NOT OpenAI-compatible, which is the whole reason
 * it needs its own parser rather than borrowing one. Codevalanche Local drives the
 * managed engine's `/api/chat` endpoint, whose terminal frame is
 * `{ message, done: true, metrics: { inputTokens, outputTokens, totalTokens, ... } }`
 * — camelCase counts under `metrics`, not `usage.prompt_tokens`. The OpenAI
 * probe reads nothing here, and the OpenAI parser would read nothing here
 * either; the kernel refuses to lend one family's parser to another precisely
 * so that silence is impossible to mistake for "no tokens were used".
 *
 * ACCOUNTING. There is none to declare and none to infer. The engine publishes
 * no cache bucket, no reasoning bucket and no request id, so this parser
 * reports the three measured counts and leaves every other field UNKNOWN
 * rather than 0. In particular it does NOT invent a `providerRequestId`: the
 * engine issues none, and a fabricated identity is worse than an absent one.
 *
 * The four count rules below are the pre-kernel reader's, verbatim — they are
 * carried across the door rather than reinvented, because each one is a
 * measured fail-closed decision:
 *
 *   1. an explicit 0 is a MEASUREMENT and survives as 0;
 *   2. a missing, negative, non-numeric or non-finite count stays `null`,
 *      never 0;
 *   3. a total is DERIVED only when both sides are known;
 *   4. a reported total that contradicts its own parts is DROPPED — neither
 *      believed nor quietly corrected.
 *
 * Rule 4 is the family's one genuinely opinionated reading and the reason this
 * migration is worth a commit: it is the only place in Codevalanche where a
 * provider's own arithmetic is refused, and moving it behind the door makes it
 * reviewable beside the other families' accounting decisions instead of living
 * in a desktop transport file.
 *
 * Only these three counts are read. The rest of the engine's metrics
 * (`outputTokPerSec`, `promptEvalMs`, `loadMs`, `visibleOutputTokens`, ...) are
 * diagnostics and stay out of the usage boundary.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"
import { isRecord } from "../../isRecord.ts"

/**
 * The Codevalanche Local terminal frame, as the managed engine emits it. The same
 * record shape arrives on both paths — the streamed `done: true` frame and the
 * buffered `/api/chat` body — so ONE door call covers the whole family and the
 * buffered-vs-streamed divergence the census's review amendment R3 closed for
 * Anthropic cannot open here.
 */
type CodevalancheLocalTerminalFrame = {
  readonly metrics?: {
    readonly inputTokens?: unknown
    readonly outputTokens?: unknown
    readonly totalTokens?: unknown
  }
}

export function parseCodevalancheLocalReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const metrics = (input.payload as CodevalancheLocalTerminalFrame).metrics
  if (!isRecord(metrics)) {
    // A frame with no metrics record measured nothing. Absent, never zeros.
    return { status: "absent", reason: "no-usage-reported" }
  }
  const inputTokens = normalizeCodevalancheProviderTokenCount(metrics.inputTokens)
  const outputTokens = normalizeCodevalancheProviderTokenCount(metrics.outputTokens)
  // Rules 3 and 4 are NOT re-implemented here any more. This parser used to
  // derive the total itself and null out a contradicting one, which made
  // `creator-local` the only family in the repo that refused — and, worse, its
  // refusal became an indistinguishable null one seam later, so the next
  // consumer re-derived input + output and republished the refused sum. The
  // reported total is now handed to the shared builder VERBATIM: the builder
  // derives when nothing was reported, judges when something was, and carries
  // the verdict on `reportedTotalTokensStatus` so a refusal survives the trip.
  const reportedTotal = normalizeCodevalancheProviderTokenCount(metrics.totalTokens)
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens,
      outputTokens,
      totalTokens: reportedTotal,
      // RULE 3, unchanged: when the engine reports no total but both sides are
      // known, the total is DERIVED. Only an absence is filled this way — a
      // refused total stays unknown.
      deriveTotalWhenUnreported: true,
      // CLOSED scope (the builder's default, stated here only in prose): the
      // engine's terminal frame publishes these three counts and no other token
      // bucket — no cache, no reasoning, no tool-use prompt — so its total has
      // nothing legitimate to contain beyond input + output. Any deviation is a
      // real fault in the engine's own arithmetic.
      //
      // The engine publishes no request id either: it stays null rather than
      // being invented from the model name or a frame counter.
    }),
  }
}

export const CODEVALANCHE_LOCAL_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "creator-local",
  // Catalog terms only. No schema is sent to the local engine and no vendor
  // token endpoint exists, so the structured-output and token-counting terms
  // are absent.
  declaredCapabilities: ["chat", "streaming", "model_discovery"],
  parseUsage: (input) => parseCodevalancheLocalReportedUsage({ payload: input.payload }),
  /**
   * UNKNOWN, on purpose. There is no vendor and no rate card: a local model
   * bills nothing. Declaring 0 would look right and would be evidence-free, so
   * it is not declared — and it costs nothing, because a local run prices on a
   * zero-rate snapshot that the derivability contract answers as `zero_rate`
   * before any cache reasoning happens.
   */
}

