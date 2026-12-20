import { classifyCodevalancheModelSelection } from "../codevalancheProviderContracts.ts"

type CodevalancheZaiReasoningEffort = "low" | "high" | "extra_high"

export type CodevalancheZaiModelCapability = {
  modelId: string
  label: string
  supportedReasoningEfforts: readonly CodevalancheZaiReasoningEffort[]
  defaultReasoningEffort: CodevalancheZaiReasoningEffort
  maxOutputTokens?: number
  zaiPlanBodyMaxTokens: number
}

export const CODEVALANCHE_ZAI_MODEL_CAPABILITIES: readonly CodevalancheZaiModelCapability[] = [
  {
    modelId: "glm-5.2",
    label: "GLM-5.2",
    supportedReasoningEfforts: ["low", "high", "extra_high"],
    defaultReasoningEffort: "extra_high",
    zaiPlanBodyMaxTokens: 64_000,
  },
  {
    modelId: "glm-5-turbo",
    label: "GLM-5-Turbo",
    supportedReasoningEfforts: ["low", "high"],
    defaultReasoningEffort: "high",
    // Z.AI Core Parameters: GLM-5-Turbo maximum max_tokens is 131072.
    maxOutputTokens: 131_072,
    zaiPlanBodyMaxTokens: 64_000,
  },
]

export function getCodevalancheZaiModelCapability(
  modelId: string | null | undefined,
): CodevalancheZaiModelCapability | null {
  const normalized = stripZaiModelPrefix(modelId ?? "").toLowerCase()
  if (!normalized) return null
  return CODEVALANCHE_ZAI_MODEL_CAPABILITIES.find((capability) => (
    capability.modelId === normalized
  )) ?? null
}

/** Produces the exact Anthropic-shape provider options used by ZCode. */
export function buildCodevalancheZaiReasoningBody(input: {
  modelId: string
  providerId: "zai" | "zai-plan"
  reasoningEffort: string | null | undefined
  maxOutputTokens?: number
}): Record<string, unknown> {
  const capability = getCodevalancheZaiModelCapability(input.modelId)
  if (!capability) throw new Error(`zai_model_unsupported:${input.modelId}`)

  if (
    input.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens <= 0)
  ) {
    throw new Error("zai_max_output_tokens_invalid")
  }

  if (
    capability.maxOutputTokens !== undefined &&
    input.maxOutputTokens !== undefined &&
    input.maxOutputTokens > capability.maxOutputTokens
  ) {
    throw new Error(
      `zai_max_output_tokens_unsupported:${capability.modelId}:${input.maxOutputTokens}:${capability.maxOutputTokens}`,
    )
  }

  const reasoningEffort = input.reasoningEffort ?? capability.defaultReasoningEffort
  if (!capability.supportedReasoningEfforts.includes(reasoningEffort as CodevalancheZaiReasoningEffort)) {
    throw new Error(`zai_reasoning_effort_unsupported:${capability.modelId}:${reasoningEffort}`)
  }
  if (input.providerId === "zai-plan" && capability.modelId === "glm-5.2") {
    if (reasoningEffort === "low") return { thinking: { type: "disabled" } }
    const budgetTokens = reasoningEffort === "high" ? 16_000 : 32_000
    return {
      thinking: { type: "enabled", budget_tokens: budgetTokens },
      output_config: { effort: reasoningEffort === "high" ? "high" : "max" },
    }
  }
  if (reasoningEffort === "low") return { thinking: { type: "disabled" } }
  if (capability.modelId === "glm-5-turbo") {
    return { thinking: { type: "enabled" } }
  }
  if (reasoningEffort === "high") {
    return {
      reasoning_effort: "high",
      thinking: { type: "enabled" },
    }
  }
  return {
    reasoning_effort: "max",
    thinking: { type: "enabled" },
  }
}

/**
 * Z.AI BYOK uses provider-published model capability, not the ZCode
 * subscription client's separate 64K compatibility policy. Models without an
 * attested BYOK maximum fail closed unless the caller supplied explicit
 * provider configuration.
 */
export function resolveCodevalancheZaiByokBodyMaxTokens(input: {
  modelId: string
  requestedMaxOutputTokens?: number
}): number {
  if (input.requestedMaxOutputTokens !== undefined) return input.requestedMaxOutputTokens
  const capability = getCodevalancheZaiModelCapability(input.modelId)
  if (!capability) throw new Error(`zai_model_unsupported:${input.modelId}`)
  if (capability.maxOutputTokens === undefined) {
    throw new Error(`zai_byok_native_max_tokens_unattested:${capability.modelId}`)
  }
  return capability.maxOutputTokens
}

function stripZaiModelPrefix(modelId: string): string {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified"
    && (selection.driverId === "zai" || selection.driverId === "zai-plan")
    ? selection.modelId
    : modelId.trim()
}
