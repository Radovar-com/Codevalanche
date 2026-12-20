import { CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS, estimateCodexLocalUserPromptTokens } from "../../lib/desktop/codexCliLocalContextBudget.ts"

/** All identities must match before measured request counts can qualify an estimate. */
export type CodexLocalContextCalibrationIdentity = {
  readonly cliVersion: string | null
  readonly cliBinarySha256: string | null
  /** Vocabulary/tokenizer configuration used by the engine, not a model label. */
  readonly tokenizerSha256: string | null
  /** The actual tokenizer implementation, independently of its vocabulary. */
  readonly tokenizerRuntimeSha256: string | null
  /** Effective template source bytes, including native normalization or overrides. */
  readonly chatTemplateSha256: string | null
  /** The native renderer implementation (for example the pinned common Minja DLL). */
  readonly rendererRuntimeSha256: string | null
  /** Canonical effective rendering/tokenization options; template bytes alone are insufficient. */
  readonly rendererOptionsSha256: string | null
  readonly toolsetSha256: string | null
  /** The Responses-to-chat conversion applied before template rendering. */
  readonly responsesTranslationSha256: string | null
}

type CalibrationCase = "minimum" | "maximum" | "resume"
export type CodexLocalContextCalibrationSample = {
  readonly kind: CalibrationCase
  readonly requestSha256: string | null
  readonly estimatedInputTokens: number | null
  readonly measuredInputTokens: number | null
  readonly measurementSource: "engine_tokenizer" | "fixture_usage" | "unknown"
}

type CalibrationError = {
  readonly requestSha256: string
  readonly estimatedInputTokens: number
  readonly measuredInputTokens: number
  /** Positive overestimates; negative underestimates. */
  readonly errorTokens: number
  readonly errorRatio: number
}

/**
 * Qualify externally captured evidence, never manufacture or apply a baseline.
 * Engine-tokenizer provenance must come from a real tokenizer/template run;
 * SSE usage supplied by a double cannot become a measured count. Missing
 * identity or counts leave errors unknown, including a missing resumed request.
 */
export function qualifyCodexLocalContextCalibration(input: {
  readonly expectedIdentity: CodexLocalContextCalibrationIdentity
  readonly identity: CodexLocalContextCalibrationIdentity
  readonly samples: readonly CodexLocalContextCalibrationSample[]
}) {
  const fields = ["cliVersion", "cliBinarySha256", "tokenizerSha256", "tokenizerRuntimeSha256", "chatTemplateSha256", "rendererRuntimeSha256", "rendererOptionsSha256", "toolsetSha256", "responsesTranslationSha256"] as const
  const incompatibleIdentityFields = fields.filter(field => {
    const expected = input.expectedIdentity[field]
    const observed = input.identity[field]
    const valid = field === "cliVersion" ? typeof expected === "string" && /^\d+\.\d+\.\d+$/u.test(expected) : sha256(expected)
    return !valid || expected !== observed
  })
  const cases = ["minimum", "maximum", "resume"] as const
  const missingCases = cases.filter(kind => !input.samples.some(sample => sample.kind === kind))
  const errors: Record<CalibrationCase, CalibrationError | null> = { minimum: null, maximum: null, resume: null }
  const requestHashes = input.samples.map(sample => sample.requestSha256)
  if (incompatibleIdentityFields.length === 0 && new Set(requestHashes).size === requestHashes.length) {
    for (const kind of cases) {
      const matching = input.samples.filter(sample => sample.kind === kind)
      if (matching.length !== 1) continue
      const sample = matching[0]
      const measured = positive(sample.measuredInputTokens)
      const estimated = nonnegative(sample.estimatedInputTokens)
      if (sample.measurementSource !== "engine_tokenizer" || !sha256(sample.requestSha256) || measured === null || estimated === null) continue
      const errorTokens = estimated - measured
      errors[kind] = { requestSha256: sample.requestSha256, estimatedInputTokens: estimated, measuredInputTokens: measured, errorTokens, errorRatio: errorTokens / measured }
    }
  }
  return { calibrated: cases.every(kind => errors[kind] !== null), incompatibleIdentityFields, missingCases, errors }
}

/**
 * Inspectable estimates for this turn. A scalar admission estimate cannot
 * account for unobserved native history, personal configuration, or drift in
 * the baseline's tokenizer/template. Preserve unknown history as null.
 */
export function estimateCodexLocalPromptComponents(input: {
  readonly displayPrompt: string
  readonly injectedInstructions?: string
  readonly dynamicToolDefinitions?: string
  /** History beyond the stable harness prefix; native activeContextTokens includes that prefix and cannot be added here. */
  readonly retainedHistoryTokens?: number | null
}) {
  const historicalHarnessTokens = CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS
  const userPromptTokens = estimateCodexLocalUserPromptTokens(input.displayPrompt)
  const applicationContextTokens = estimateCodexLocalUserPromptTokens(input.injectedInstructions ?? "")
  const dynamicToolTokens = estimateCodexLocalUserPromptTokens(input.dynamicToolDefinitions ?? "")
  const estimatedCurrentTurnTokens = historicalHarnessTokens + userPromptTokens + applicationContextTokens + dynamicToolTokens
  const retainedHistoryTokens = nonnegative(input.retainedHistoryTokens)
  return {
    calibrated: false as const, historicalHarnessTokens, userPromptTokens, applicationContextTokens, dynamicToolTokens,
    estimatedCurrentTurnTokens, retainedHistoryTokens,
    estimatedTotalTokens: retainedHistoryTokens === null ? null : estimatedCurrentTurnTokens + retainedHistoryTokens,
  }
}

function positive(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
}

function nonnegative(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}
