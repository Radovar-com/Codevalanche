/**
 * The Claude CLI family's implementation of the provider capability SPI —
 * tranche 4 of the kernel migration (Moonshot, Gemini, Grok preceded it).
 *
 * Browser-safe on purpose: it imports the kernel (which imports no Node
 * built-in) and nothing else, so the same declaration answers both the runtime
 * and a Studio surface. Transport, process spawning, session continuity and
 * pricing stay in `claudeCliTextModelRuntime.ts` / `claudeCliStreamCollector.ts`.
 *
 * Capability declarations are explicit positives only and are byte-identical
 * to the legacy catalog row this SPI shadows (pinned by "a migrated family's
 * SPI and its catalog row still agree" in
 * `tests/ai-provider-capability-kernel.test.mts`): chat, streaming, tool_use
 * and reasoning_effort. Nothing is widened during the migration — json_mode,
 * vision, embeddings and model_discovery stay undeclared and the kernel
 * denies them.
 *
 * THE WIRE SHAPE this parser reads is NOT an HTTP API response. The Claude CLI
 * provider drives Claude Code with `--output-format stream-json` and its usage
 * envelope is the terminal `{"type":"result"}` stream event: token counts sit
 * under `usage` in Anthropic's snake_case spellings (`input_tokens`,
 * `output_tokens`, `total_tokens`, `cache_creation_input_tokens`,
 * `cache_read_input_tokens`, and the reasoning fallbacks
 * `reasoning_output_tokens` / `reasoning_tokens` / `thinking_tokens` the
 * pre-kernel reader already accepted). Cost (`total_cost_usd`) and timing
 * fields live on the event itself and remain telemetry, not usage — the
 * kernel contract deliberately owns no pricing.
 *
 * `providerRequestId` is ALWAYS null for this family: the only identity the
 * result event carries is `session_id`, which is a resumable conversation
 * handle, not a provider request id, and it is redaction-sensitive. Promoting
 * it to a request id would leak a session handle into usage rows.
 */

import {
  buildCodevalancheProviderReportedUsage,
  normalizeCodevalancheProviderTokenCount,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseResult,
} from "../codevalancheProviderCapabilityKernel.ts"

/**
 * A payload that actively contradicts itself: it names a token count with a
 * numeric value no count can have (negative, or non-finite). The pre-kernel
 * hand reader let a negative `input_tokens` flow through verbatim; this SPI
 * throws typed instead of reporting a plausible-looking number. The kernel
 * door converts the throw into `absent`/`parser-error`, so the turn's usage
 * reads UNKNOWN — never a fabricated count.
 */
export class ClaudeCliContradictoryUsageError extends Error {
  readonly code = "claude_cli_contradictory_usage" as const

  constructor(field: string, detail: string) {
    super(
      `claude_cli_contradictory_usage: ${field} ${detail}; `
      + `refusing to report a plausible number instead`,
    )
    this.name = "ClaudeCliContradictoryUsageError"
  }
}

/**
 * The terminal `result` stream-json event, reduced to what the usage parser
 * reads. Everything is `unknown` because the payload crosses a process
 * boundary from an external CLI.
 */
type ClaudeCliResultEventPayload = {
  readonly usage?: unknown
}

function readClaudeCliTokenCount(
  usage: Record<string, unknown>,
  field: string,
): number | null {
  const value = usage[field]
  if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) {
    throw new ClaudeCliContradictoryUsageError(
      field,
      `reported ${String(value)}, which no token count can be`,
    )
  }
  return normalizeCodevalancheProviderTokenCount(value)
}

function readClaudeCliReasoningTokens(usage: Record<string, unknown>): number | null {
  // The fallback chain the pre-kernel reader accepted, in the same order. The
  // first spelling PRESENT as a number answers; a contradictory value in it
  // throws rather than silently falling through to the next spelling.
  for (const field of ["reasoning_output_tokens", "reasoning_tokens", "thinking_tokens"]) {
    const count = readClaudeCliTokenCount(usage, field)
    if (count !== null) return count
  }
  // Where the CLI actually reports it. Captured from a real stream-json result
  // event (CLI 2.1.241): `usage.output_tokens_details.thinking_tokens`. All
  // three spellings above are read at the TOP level of `usage`, so every Claude
  // CLI run recorded reasoningOutputTokens as null while the CLI was reporting
  // it — in that capture, 33 of 40 output tokens.
  //
  // Last in the chain, not first, so a payload that reports a top-level
  // spelling today keeps the exact number it reports today.
  //
  // Codevalanche's Grok SPI already reads this nested shape; only this one did not.
  const details = usage.output_tokens_details
  if (!isRecord(details)) return null
  for (const field of ["reasoning_tokens", "thinking_tokens"]) {
    const count = readClaudeCliTokenCount(details, field)
    if (count !== null) return count
  }
  return null
}

/**
 * Parses the terminal `result` event of Claude Code's stream-json output.
 *
 * - No `usage` record at all (missing key, or an explicit `usage: null`) is
 *   absent — the CLI said nothing, and nothing may never read as zero.
 * - A `usage` key that is present but not an object is contradictory: the
 *   event claims usage while carrying a shape no usage can have. Typed throw,
 *   which the kernel door reads as `absent`/`parser-error`.
 * - Token counts in impossible numeric values (negative, non-finite) are
 *   contradictory: typed throw, never a rounded-into-plausibility number.
 */
export function parseClaudeCliReportedUsage(input: {
  readonly payload: unknown
}): CodevalancheProviderUsageParseResult {
  if (!isRecord(input.payload)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const payload = input.payload as ClaudeCliResultEventPayload
  if (payload.usage !== undefined && payload.usage !== null && !isRecord(payload.usage)) {
    throw new ClaudeCliContradictoryUsageError(
      "usage",
      "is present but is not a usage object",
    )
  }
  if (!isRecord(payload.usage)) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  const usage = payload.usage
  return {
    status: "reported",
    usage: buildCodevalancheProviderReportedUsage({
      inputTokens: readClaudeCliTokenCount(usage, "input_tokens"),
      outputTokens: readClaudeCliTokenCount(usage, "output_tokens"),
      totalTokens: readClaudeCliTokenCount(usage, "total_tokens"),
      cacheCreationInputTokens: readClaudeCliTokenCount(usage, "cache_creation_input_tokens"),
      cacheReadInputTokens: readClaudeCliTokenCount(usage, "cache_read_input_tokens"),
      reasoningOutputTokens: readClaudeCliReasoningTokens(usage),
      // Deliberately null: session ids are resumable conversations, not
      // provider request ids. See the module comment.
      providerRequestId: null,
    }),
  }
}

export const CLAUDE_CLI_CAPABILITY_SPI: CodevalancheProviderCapabilitySpi = {
  driverId: "anthropic-cli",
  // Catalog terms only. Three kernel-only terms were CONSIDERED and refused,
  // each for a stated reason rather than by omission:
  //
  //  - `vision`: `invokeClaudeCliTextModelWithRuntime` throws
  //    `claude_cli_text_multipart_unsupported` on a multipart prompt. The
  //    EXTERNAL-agent route for this same family does carry image bytes
  //    (`claudeCliExternalAgentProvider.ts` consumes
  //    `codevalancheDesktopNativeAttachments`), which is precisely the problem: the
  //    capability differs per transport and this declaration is per family.
  //    Declaring it would fix a Settings chip and break the text route.
  //  - `native_structured_output`: `buildClaudeCliTextModelArgs` really does
  //    push `--json-schema <schema>`, so a schema-constrained route plausibly
  //    exists here. Declaring it would flip `shouldUseNativeAgentLoopJsonSchema`
  //    for every Claude subscription write, and no run in this repo exercises
  //    the flag end to end. Recorded as a residual, not asserted.
  //  - a reasoning MECHANISM: the same builder pushes `--effort`, but the
  //    capability profile's mechanism vocabulary has no arm for a CLI flag and
  //    inventing one would change what the profile publishes today ("none").
  declaredCapabilities: ["chat", "streaming", "tool_use", "reasoning_effort"],
  parseUsage: (input) => parseClaudeCliReportedUsage({ payload: input.payload }),
  /**
   * Same 2x worst case as the `anthropic` driver, and for a reason that is NOT
   * "the wire shape looks the same": this CLI is Anthropic's own client running
   * Anthropic's own models, so its `cache_creation_input_tokens` is denominated
   * in the very rate card quoted below. A third party that merely mimics the
   * Anthropic wire shape would inherit nothing from this citation and must
   * declare `unknown`.
   *
   * Scope note: the multiplier describes the API RATE CARD. It says nothing
   * about what a Claude subscription plan charges at the margin — that is a
   * billing MODE question, answered elsewhere by
   * `resolveCodevalancheDesktopAiProviderBillingMode`, and it is deliberately not
   * folded in here.
   */
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
