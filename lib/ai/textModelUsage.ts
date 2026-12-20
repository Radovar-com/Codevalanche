import {
  normalizeTextModelCacheAccounting,
  type ReportedTotalScope,
  type TextModelCacheAccountingSemantics,
} from "./textModelCacheAccounting.ts"
import type {
  SupportedAiProvider,
  TextModelUsage,
} from "./textModels.ts"

export function buildTextModelUsage(input: {
  provider: SupportedAiProvider
  modelId: string
  providerRequestId?: string | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cacheReadInputTokens?: number | null
  cacheCreationInputTokens?: number | null
  reasoningOutputTokens?: number | null
  /**
   * How this provider counts its own input tokens. Defaults to "inclusive",
   * which is what every OpenAI-shaped transport reports. Anthropic-shaped
   * transports report cache reads and writes OUTSIDE `input_tokens` and must
   * say so, or their turns silently under-report the real input.
   */
  cacheAccounting?: TextModelCacheAccountingSemantics
  /**
   * What this family declares its reported total covers. Defaults to the
   * stricter `"closed"` reading — see `judgeReportedTotalTokens`. Only a family
   * whose vendor documents extra summands (Gemini) declares `"open"`.
   */
  reportedTotalScope?: ReportedTotalScope
}): TextModelUsage {
  const accounting = normalizeTextModelCacheAccounting({
    semantics: input.cacheAccounting ?? "inclusive",
    reportedInputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    reportedTotalTokens: input.totalTokens,
    reportedTotalScope: input.reportedTotalScope,
    cacheReadInputTokens: input.cacheReadInputTokens,
    cacheCreationInputTokens: input.cacheCreationInputTokens,
  })
  const source = accounting.inputTokens !== null
    || accounting.outputTokens !== null
    || accounting.totalTokens !== null
    ? "provider"
    : "unavailable"

  return {
    provider: input.provider,
    modelId: input.modelId,
    providerRequestId: input.providerRequestId ?? null,
    inputTokens: accounting.inputTokens,
    outputTokens: accounting.outputTokens,
    totalTokens: accounting.totalTokens,
    cacheReadInputTokens: accounting.cacheReadInputTokens,
    cacheCreationInputTokens: accounting.cacheCreationInputTokens,
    reasoningOutputTokens: input.reasoningOutputTokens ?? null,
    source,
  }
}

export function readStringField(source: unknown, keys: string[]) {
  const record = isRecord(source) ? source : {}
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) {
      return value
    }
  }
  return null
}

export function readTokenCount(source: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = normalizeTokenCount(source[key])
    if (value !== null) {
      return value
    }
  }
  return null
}

export function normalizeTokenCount(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
