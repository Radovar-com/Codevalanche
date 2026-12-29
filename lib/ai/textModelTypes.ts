import type { SUPPORTED_AI_PROVIDER_IDS } from "./textModelProviderTypes.ts"

export type TextModelReasoningEffort = "low" | "medium" | "high" | "extra_high" | "max" | "ultra"

export type TextModelUsage = {
  provider: (typeof SUPPORTED_AI_PROVIDER_IDS)[number]
  modelId: string
  providerRequestId?: string | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  /** Provider-reported prompt-cache reads. Unknown stays null. */
  cacheReadInputTokens?: number | null
  /** Provider-reported prompt-cache writes/creation. Unknown stays null. */
  cacheCreationInputTokens?: number | null
  /** Provider-reported hidden reasoning output. Unknown stays null. */
  reasoningOutputTokens?: number | null
  source: "provider" | "unavailable" | "cache"
}
