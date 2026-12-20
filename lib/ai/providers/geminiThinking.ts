import type { ThinkingLevel } from "@google/genai"

import { classifyCodevalancheModelSelection } from "../codevalancheProviderContracts.ts"
import type {
  TextModelReasoningEffort,
} from "../textModels.ts"

export function resolveGeminiThinkingConfig(
  modelId: string,
  effort: TextModelReasoningEffort | undefined,
) {
  if (!effort) return null
  const normalized = stripGeminiProviderPrefix(modelId).trim().toLowerCase()
  if (/^gemini-3(?:\.|-)/.test(normalized)) {
    return resolveGeminiThinkingLevelConfig(effort)
  }
  return resolveGeminiThinkingBudgetConfig(normalized, effort)
}

function resolveGeminiThinkingLevelConfig(
  effort: TextModelReasoningEffort,
) {
  switch (effort) {
    case "low":
      return { thinkingLevel: toGeminiThinkingLevel("LOW") }
    case "medium":
      return { thinkingLevel: toGeminiThinkingLevel("MEDIUM") }
    case "high":
    case "extra_high":
      return { thinkingLevel: toGeminiThinkingLevel("HIGH") }
    case "max":
    case "ultra":
      throw new Error(`gemini_reasoning_effort_unsupported:${effort}`)
  }
}

function resolveGeminiThinkingBudgetConfig(
  modelId: string,
  effort: TextModelReasoningEffort,
) {
  const maxThinkingBudget = modelId.includes("pro") ? 32768 : 24576
  switch (effort) {
    case "low":
      return { thinkingBudget: 1024 }
    case "medium":
      return { thinkingBudget: -1 }
    case "high":
      return { thinkingBudget: Math.min(8192, maxThinkingBudget) }
    case "extra_high":
      return { thinkingBudget: maxThinkingBudget }
    case "max":
    case "ultra":
      throw new Error(`gemini_reasoning_effort_unsupported:${effort}`)
  }
}

function toGeminiThinkingLevel(value: "LOW" | "MEDIUM" | "HIGH"): ThinkingLevel {
  return value as ThinkingLevel
}

function stripGeminiProviderPrefix(modelId: string) {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && selection.driverId === "gemini"
    ? selection.modelId
    : modelId.trim()
}
