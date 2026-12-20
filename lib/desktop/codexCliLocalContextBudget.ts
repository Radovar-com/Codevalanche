/**
 * The context budget of one Codex turn on a Codevalanche-served local model.
 *
 * Measured, 2026-09-04 (COMPUTER-USE-TEST-20260904.md, D30/D31 and the Round 9
 * addendum):
 *
 *   - Codex's FIRST request on the loopback facade carried 8,916 prompt tokens
 *     for a short user prompt: the harness's own instructions and tool catalog
 *     are most of that. Against a model loaded with 8K the engine answered
 *     `context_window_exceeded`, after the run had already been admitted.
 *   - A Gemma 4 run at 16K read `index.html` twice inside the turn, filled the
 *     window, and died with `502 Bad Gateway` from `/v1/responses` — the
 *     transcript showed the raw status and nothing about the window.
 *
 * Two answers live here, both pure so a test needs no engine:
 *
 *   `describeCodexLocalContextRefusal`    BEFORE the spawn: the estimate for
 *                                          this prompt against the window the
 *                                          engine actually loaded, refused with
 *                                          both numbers when it cannot fit --
 *                                          only on the Codex version it was
 *                                          measured on (F4, see below).
 *   `describeCodexLocalContextExhaustion` AFTER a terminal transport failure:
 *                                          a 502 or a typed overflow mapped to
 *                                          a sentence that names how much of
 *                                          the window the turn had reached.
 *
 * Native thread compaction belongs to the Codex control adapter. This module
 * estimates an ordinary turn and never rewrites native or R14 history.
 */

/**
 * Codex's own prompt overhead on the local route, as the ENGINE tokenized it.
 *
 * H07, measured 2026-09-14. The real `codex.exe` 0.154.0 was driven through an
 * isolated `CODEX_HOME` carrying nothing but one `[model_providers.*]` entry,
 * its whole `/v1/responses` body was captured on the wire (42,590 bytes), and
 * that exact body was replayed at the loopback facade in front of
 * Qwen3.8-27B. llama-server counted it: **9,340 tokens**, reported back
 * verbatim in the engine's own `context_window_exceeded` refusal. The previous
 * value, 8,916, was measured on 0.153.4 on 2026-09-04 and the CLI has grown
 * since.
 *
 * The number is a tokenizer's, not a rule of thumb's, and it is very slightly
 * CONSERVATIVE: the captured turn carried a ~60-character user prompt of its
 * own, so roughly sixteen of those tokens are the task rather than the
 * overhead. An admission check errs on the safe side by that much.
 *
 * Where the 42,590 bytes go, for whoever reads this next: 17,314 Codex's own
 * `instructions`, 18,138 its nine built-in tools (of which `multi_agent_v1`
 * alone is 9,954 and the three goal tools 2,981), 5,371 the input items (4,409
 * of it Codex's own developer context). Codevalanche's contribution was 465
 * bytes of Windows workspace guidance — 1.1% — and is nothing since #55
 * (owner, 11 Oct 2026). The bulk is the harness's
 * own configuration, and this product does not write the harness's
 * configuration.
 */
export const CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS = 9_340

/** Historical tokenizer measurement, not a measurement of every current model. */
export const CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_PROVENANCE = Object.freeze({
  cliVersion: "0.154.0",
  tokenizerModel: "Qwen3.8-27B",
  cliBinarySha256: null,
  tokenizerSha256: null,
  tokenizerRuntimeSha256: null,
  chatTemplateSha256: null,
  rendererRuntimeSha256: null,
  rendererOptionsSha256: null,
  toolsetSha256: null,
  responsesTranslationSha256: null,
  requestSha256: null,
  measuredTokens: 9_340,
})

/**
 * F4 (verified findings, 10 Oct 2026): whether the pre-spawn estimate was
 * measured on the Codex version about to run. Only then may it refuse a turn
 * before Codex tries. On any other version (the shipped 0.156.1 included) it
 * is advisory: Codex decides, and its own `context_window_exceeded` reaches
 * the run verbatim (`describeCodexLocalContextExhaustion`). Refusing on
 * another version's number was an artificial barrier.
 */
export function isCodexLocalContextBudgetCalibratedFor(cliVersion: string | null | undefined): boolean {
  return typeof cliVersion === "string" && cliVersion.trim() === CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_PROVENANCE.cliVersion
}

/**
 * Room the turn keeps for the model's answer. A constant of its own, because
 * it is a CHOICE, while the overhead beside it is a measurement — deriving one
 * from the other meant that re-measuring the overhead silently ate the answer.
 */
export const CODEX_LOCAL_ANSWER_HEADROOM_TOKENS = 3_372

/**
 * The smallest window the Codex harness completes a turn in on a local model:
 * the measured overhead plus room to answer. The Claude local route's refusal
 * copy recommends Codex only when the window clears this.
 */
export const CODEX_LOCAL_MINIMUM_CONTEXT_TOKENS =
  CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS + CODEX_LOCAL_ANSWER_HEADROOM_TOKENS

/**
 * Characters per token for the estimate. Four is the usual rule of thumb for
 * English prose and code on current tokenizers; the estimate is labelled as
 * one in every sentence that quotes it.
 */
const ESTIMATE_CHARS_PER_TOKEN = 4

/**
 * How full the window must have been for a 502 to be described as a filled
 * window rather than as an engine failure of unknown cause.
 */
const EXHAUSTION_RATIO = 0.75

export type CodexLocalContextVerdict = {
  readonly code: string
  readonly message: string
}

/** The prompt's own share of the estimate, without the harness overhead. */
export function estimateCodexLocalUserPromptTokens(displayPrompt: string): number {
  const text = typeof displayPrompt === "string" ? displayPrompt : ""
  return Math.ceil(text.length / ESTIMATE_CHARS_PER_TOKEN)
}

/**
 * Overhead plus the prompt: what the first request is expected to carry.
 * `injectedInstructions` is anything added to the turn input beside the
 * person's prompt; it counts against the same window and is therefore inside
 * the same estimate. (#55, 11 Oct 2026: Codevalanche adds nothing; the Windows
 * workspace facts it used to add are gone.)
 */
export function estimateCodexLocalPromptTokens(displayPrompt: string, injectedInstructions = "", dynamicToolDefinitions = ""): number {
  return CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS + estimateCodexLocalUserPromptTokens(displayPrompt)
    + estimateCodexLocalUserPromptTokens(injectedInstructions) + estimateCodexLocalUserPromptTokens(dynamicToolDefinitions)
}

/**
 * Refuse before the spawn when the estimated first request plus room to
 * answer does not fit the effective window. Null when the window is unknown
 * (the meter then reports exact tokens with no ratio, as before) or when the
 * prompt fits.
 */
export function describeCodexLocalContextRefusal(input: {
  readonly effectiveWindowTokens: number | null
  readonly maxWindowTokens: number | null
  readonly displayPrompt: string
  /** Text Codevalanche adds to the turn input itself; counted as overhead. */
  readonly injectedInstructions?: string
  /** Additional host tool definitions, beyond the baseline native toolset. */
  readonly dynamicToolDefinitions?: string
  readonly modelLabel: string
}): CodexLocalContextVerdict | null {
  const effective = positive(input.effectiveWindowTokens)
  if (effective === null) return null
  const promptTokens = estimateCodexLocalUserPromptTokens(input.displayPrompt)
  const overhead = CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS
    + estimateCodexLocalUserPromptTokens(input.injectedInstructions ?? "")
    + estimateCodexLocalUserPromptTokens(input.dynamicToolDefinitions ?? "")
  const estimated = overhead + promptTokens
  const required = estimated + CODEX_LOCAL_ANSWER_HEADROOM_TOKENS
  if (effective >= required) return null
  const max = positive(input.maxWindowTokens)
  const cappedByBuild = max !== null && max < required
  const remedy = cappedByBuild
    ? ` ${input.modelLabel} tops out at ${formatTokens(max)} tokens on this build, so shorten the prompt or pick a smaller model.`
    : " Shorten the prompt, or raise the default context for local models in Settings > Local Models > Runtime."
  return {
    code: "local_engine_context_too_small_for_codex",
    message: `Codex needs about ${formatTokens(required)} tokens of context for this prompt (an estimated ${formatTokens(estimated)}: the harness's own ${formatTokens(overhead)} plus about ${formatTokens(promptTokens)} for your prompt, and ${formatTokens(CODEX_LOCAL_ANSWER_HEADROOM_TOKENS)} to answer), but ${input.modelLabel} is loaded with ${formatTokens(effective)} on this PC.${remedy}`,
  }
}

/** The transport failure the Codex CLI reported last, as the provider saw it. */
export type CodexLocalTransportFailure = {
  readonly status: number | null
  readonly code: string | null
  readonly reason: string
}

/**
 * A terminal local-route failure that is really the window: the engine's typed
 * overflow (`context_window_exceeded`, a 400 at the door) or the anonymous
 * `502 Bad Gateway` the facade answers when llama-server fails mid-turn.
 *
 * The typed overflow already carries the engine's own two numbers in its
 * sentence, so that sentence is kept verbatim. A typed overflow with no such
 * sentence -- Codex's own `codexErrorInfo: "contextWindowExceeded"`, which is
 * how a turn that FILLED the loaded window while answering comes back since
 * 14 Oct 2026 -- has no words of its own to keep, so its message is the bare
 * code and the run reads the localized context-window sentence
 * (`studio.runStatus.failureContextWindow`) rather than a fixed English line
 * that would claim the prompt itself did not fit. The 502 carries nothing: the
 * numbers come from the last retained-context reading the CLI reported on this
 * thread. The uncalibrated pre-spawn estimate cannot establish the cause of a
 * generic 502. Null when no reading arrived, when
 * the failure is neither, or when the window is unknown — a genuine
 * infrastructure fault is never relabelled as a full window.
 */
export function describeCodexLocalContextExhaustion(input: {
  readonly failure: CodexLocalTransportFailure | null
  readonly activeContextTokens: number | null
  readonly estimatedPromptTokens: number | null
  readonly effectiveWindowTokens: number | null
  readonly modelLabel: string
}): CodexLocalContextVerdict | null {
  const failure = input.failure
  if (!failure) return null
  const reason = failure.reason.trim()
  if (failure.code === "context_window_exceeded" || /\bcontext_window_exceeded\b/u.test(reason)) {
    const sentence = /The prompt (?:is \d+ tokens, which )?does not fit this model's effective context window[^"}\n]*/u
      .exec(reason)?.[0]?.trim()
    return { code: "context_window_exceeded", message: sentence || "context_window_exceeded" }
  }
  const badGateway = failure.status === 502 || /\b502\b|bad gateway/iu.test(reason)
  if (!badGateway) return null
  const window = positive(input.effectiveWindowTokens)
  const reached = positive(input.activeContextTokens)
  if (window === null || reached === null) return null
  const held = `about ${formatTokens(reached)} of the ${formatTokens(window)}-token context window ${input.modelLabel} is loaded with on this PC`
  if (reached / window >= EXHAUSTION_RATIO) {
    return {
      code: "local_engine_context_window_filled",
      message: `The local engine stopped answering (502 Bad Gateway) after this run filled ${held}. Start a new conversation or shorten the prompt; to keep more history in one run, load the model with a larger context under Settings > Local Models > Runtime.`,
    }
  }
  return {
    code: "local_engine_upstream_failed",
    message: `The local engine stopped answering (502 Bad Gateway) while this run held ${held}; the window was not full, so the cause is the engine itself. Try again; if it repeats, restart the local engine from Settings > Local Models.`,
  }
}

function positive(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
}

function formatTokens(value: number): string {
  return value.toLocaleString("en-US")
}
