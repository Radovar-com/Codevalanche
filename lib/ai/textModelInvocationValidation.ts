import { buildCodevalancheZaiReasoningBody } from "./providers/zaiModelReasoningContract.ts"
import {
  resolveTextModelProviderId,
  type SupportedAiProvider,
} from "./textModelProviderIds.ts"
import type { TextModelReasoningEffort } from "./textModels.ts"
import { normalizeClaudeCliReasoningEffort } from "../desktop/claudeCliInvocationIdentity.ts"
import { resolveCodevalancheAiBillingMode, type CodevalancheAiBillingMode } from "./modelBillingMode.ts"

export class TextModelInvocationValidationError extends Error {
  readonly code = "text_model_invocation_invalid"

  constructor(message: string) {
    super(message)
    this.name = "TextModelInvocationValidationError"
  }
}

type TextModelInvocationValidationInput = {
  modelId: string
  billingMode?: CodevalancheAiBillingMode
  reasoningEffort?: TextModelReasoningEffort
  maxOutputTokens?: number
}

const TEXT_MODEL_REASONING_EFFORTS = new Set<TextModelReasoningEffort>([
  "low",
  "medium",
  "high",
  "extra_high",
  "max",
  "ultra",
])

export function parseOptionalTextModelReasoningEffort(
  value: unknown,
): TextModelReasoningEffort | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string" && TEXT_MODEL_REASONING_EFFORTS.has(value as TextModelReasoningEffort)) {
    return value as TextModelReasoningEffort
  }
  throw new TextModelInvocationValidationError("reasoning_effort_invalid")
}

export function validateTextModelInvocation(
  input: TextModelInvocationValidationInput & { allowAuto: true },
): SupportedAiProvider | null
export function validateTextModelInvocation(
  input: TextModelInvocationValidationInput & { allowAuto?: false },
): SupportedAiProvider

/**
 * Pure, model-aware validation at the common invocation boundary. This must
 * run before credential authority, provider preflight, network, or process
 * work so widened transport values cannot silently inherit provider defaults.
 */
export function validateTextModelInvocation(input: {
  modelId: string
  billingMode?: CodevalancheAiBillingMode
  reasoningEffort?: TextModelReasoningEffort
  maxOutputTokens?: number
  allowAuto?: boolean
}): SupportedAiProvider | null {
  if (input.allowAuto && input.modelId.trim().toLowerCase() === "auto") {
    if (input.reasoningEffort === "max" || input.reasoningEffort === "ultra") {
      throw new TextModelInvocationValidationError(
        `auto_reasoning_effort_unsupported:${input.reasoningEffort}`,
      )
    }
    return null
  }
  try {
    const provider = assertTextModelInvocationSelection(input)
    resolveCodevalancheAiBillingMode(input)
    return provider
  } catch (error) {
    throw asInvocationValidationError(error)
  }
}

/**
 * Raw provider guard reused by direct provider entry points. The common seam
 * wraps these stable messages in TextModelInvocationValidationError, while
 * direct callers retain their existing error shape.
 */
export function assertTextModelInvocationSelection(
  input: TextModelInvocationValidationInput,
  expectedProvider?: SupportedAiProvider,
): SupportedAiProvider {
  const provider = resolveTextModelProviderId(input.modelId)
  if (expectedProvider && provider !== expectedProvider) {
    throw new Error(
      `text_model_provider_mismatch:${expectedProvider}:${provider}:${input.modelId}`,
    )
  }
  switch (provider) {
    case "anthropic-cli":
      normalizeClaudeCliReasoningEffort(input.modelId, input.reasoningEffort)
      break
    case "zai":
    case "zai-plan":
      buildCodevalancheZaiReasoningBody({
        modelId: input.modelId,
        providerId: provider,
        reasoningEffort: input.reasoningEffort,
        maxOutputTokens: input.maxOutputTokens,
      })
      break
    case "anthropic":
      if (input.reasoningEffort) {
        throw new Error(`anthropic_reasoning_effort_unsupported:${input.reasoningEffort}`)
      }
      break
    case "gemini":
    case "openai":
      rejectClaudeOnlyReasoningEffort(provider, input.reasoningEffort)
      break
    case "grok":
      if (input.reasoningEffort) {
        throw new Error(`grok_reasoning_effort_unsupported:${input.reasoningEffort}`)
      }
      break
    case "moonshot":
      // V1 publishes no reasoning control for Kimi. Refusing here, at the
      // common seam, keeps a widened transport value from reaching the route
      // and silently inheriting some other provider's default.
      if (input.reasoningEffort) {
        throw new Error(`moonshot_reasoning_effort_unsupported:${input.reasoningEffort}`)
      }
      break
    case "meta":
      // Same posture as Moonshot, for a third vendor reason: Muse Spark
      // "always reasons" and Meta publishes no `reasoning_effort` control for
      // it, so there is nothing for Codevalanche's six-level vocabulary to map
      // onto. The route refuses it again (`meta_reasoning_unsupported`); this
      // is defence in depth, not a duplicate.
      if (input.reasoningEffort) {
        throw new Error(`meta_reasoning_effort_unsupported:${input.reasoningEffort}`)
      }
      break
    case "deepseek":
      // Same posture as Moonshot, for a different vendor reason: DeepSeek
      // exposes no reasoning-effort control at all — both `deepseek-flash` and
      // `deepseek-v4-pro` run thinking mode by default and choose their own
      // depth, and neither takes a budget from the caller. Refusing at this
      // common seam keeps a widened transport value from reaching the route and
      // silently inheriting some other provider's default. The route refuses it
      // again (`deepseek_reasoning_unsupported`); this is defence in depth, not
      // a duplicate.
      if (input.reasoningEffort) {
        throw new Error(`deepseek_reasoning_effort_unsupported:${input.reasoningEffort}`)
      }
      break
    case "creator-local":
    case "lmstudio":
    case "openai-compatible-local":
      if (input.reasoningEffort === "max" || input.reasoningEffort === "ultra") {
        throw new Error(`local_reasoning_effort_unsupported:${provider}:${input.reasoningEffort}`)
      }
      break
  }
  return provider
}

function rejectClaudeOnlyReasoningEffort(
  provider: "gemini" | "openai",
  effort: TextModelReasoningEffort | undefined,
): void {
  if (effort === "max" || effort === "ultra") {
    throw new Error(`${provider}_reasoning_effort_unsupported:${effort}`)
  }
}

function asInvocationValidationError(error: unknown): TextModelInvocationValidationError {
  if (error instanceof TextModelInvocationValidationError) return error
  return new TextModelInvocationValidationError(error instanceof Error ? error.message : String(error))
}
