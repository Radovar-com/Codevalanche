import type { CodevalancheAgentReasoningEffort } from "../agent/codevalancheAgentPlatformKernel.ts"
import { isCodevalancheHarnessDefaultModelId } from "../ai/codevalancheHarnessDefaultModel.ts"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../ai/codevalancheAgentDefaultChoiceCodec.ts"
import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import {
  getCodevalancheDesktopClaudeCliModelCapability,
  type CodevalancheDesktopClaudeCliReasoningEffort,
} from "./codevalancheDesktopClaudeCliModels.ts"
import { CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT, isCodevalancheClaudeCliModelAlias } from "./codevalancheDesktopClaudeCliLiveModels.ts"

export class ClaudeCliModelIdValidationError extends Error {
  readonly code = "claude_model_id_invalid"

  constructor() {
    super("claude_model_id_invalid")
    this.name = "ClaudeCliModelIdValidationError"
  }
}

/** Validate transport syntax without changing a native model's opaque bytes. */
export function assertClaudeCliModelId(value: string | null | undefined): void {
  if (value == null) return
  const selection = classifyCodevalancheModelSelection(value)
  const modelId = selection.kind === "qualified" ? selection.modelId : value
  if (modelId.startsWith("-") || /[\s\p{Cc}]/u.test(value)) {
    throw new ClaudeCliModelIdValidationError()
  }
}

/** Shared caller guard; other providers and auto keep their existing contracts. */
export function assertClaudeCliSelectedModelId(value: string | null | undefined, driverId?: string | null): void {
  if (value == null) return
  const selection = classifyCodevalancheModelSelection(value)
  if (((selection.kind === "qualified" || selection.kind === "empty-model") && selection.driverId === "anthropic-cli")
    || (driverId === "anthropic-cli" && selection.kind !== "auto" && value.trim())) {
    assertClaudeCliModelId(value)
  }
}

export function normalizeClaudeCliReasoningEffort(
  modelId: string | null | undefined,
  value: CodevalancheAgentReasoningEffort | CodevalancheDesktopClaudeCliReasoningEffort | null | undefined,
): string | undefined {
  assertClaudeCliModelId(modelId)
  if (!modelId?.trim() && value == null) return undefined
  const capability = getCodevalancheDesktopClaudeCliModelCapability(modelId)
  const normalizedModelId = modelId?.trim() || "auto"
  if (!capability) {
    // A future/custom concrete model still reaches the exact native harness.
    // No local capability is claimed; its own response decides support.
    if (modelId?.trim() && normalizedModelId !== "auto") return value ?? undefined
    throw new Error(`claude_model_unsupported:${normalizedModelId}`)
  }
  if (value == null) return undefined
  // The picker offers what the CLI declared for the run's own connection; this
  // guard may read another connection's (the most recent) observation, so a
  // level the static contract names is accepted too -- but never for a model
  // the CLI declares without effort at all (Haiku): that model gets no
  // --effort. Claude Code itself is the final authority on the value it receives.
  const declaresEffort = capability.supportedReasoningEfforts.length > 0
  const pinned = declaresEffort ? getCodevalancheDesktopClaudeCliModelCapability(modelId, { staticOnly: true }) : null
  // "ultracode" is Claude Code's own `--effort` alias (effort xhigh with
  // Ultracode on). The picker offers it where the CLI reported Ultracode
  // available, which puts it in the live list above; a request read against
  // another connection's observation, or queued before that answer, still
  // passes for a model that takes xhigh -- the level the alias selects.
  const ultracodeAlias = value === CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT && declaresEffort
    && (capability.supportedReasoningEfforts.includes("xhigh") || (pinned?.supportedReasoningEfforts.includes("xhigh") ?? false))
  if (!ultracodeAlias
    && !capability.supportedReasoningEfforts.includes(value)
    && !(pinned?.supportedReasoningEfforts.includes(value) ?? false)) {
    throw new Error(`claude_reasoning_effort_unsupported:${normalizedModelId}:${value}`)
  }
  return value
}

export function createClaudeCliExecutedModelIdentity() {
  let modelId: string | null = null
  let failure: string | null = null
  return {
    record(value: unknown) {
      if (typeof value !== "string" || !value.trim()) return
      const nextModelId = value.trim()
      // #120: the init frame names the configured variant (`...[1m]`), an
      // assistant message the API's base id; the first name is kept.
      if (modelId && modelId !== nextModelId && claudeCliBaseModelId(modelId) !== claudeCliBaseModelId(nextModelId)) {
        failure = `Claude CLI reported inconsistent model identities: ${modelId} then ${nextModelId}.`
        return
      }
      modelId = nextModelId
    },
    modelId: () => modelId,
    failure: () => failure,
  }
}

/**
 * #120: whether the model Claude Code reported is the one this run asked for.
 * A model picked by its exact id must be exactly that model. An alias
 * (`opus[1m]`) is Claude Code's to resolve, and "Default (from the harness
 * settings)" names none: whatever the harness chose is the answer, as long as
 * it named one.
 */
export function claudeCliExecutedModelMatches(expected: string | CodevalancheAgentDefaultChoice | null | undefined, executed: string | null | undefined): executed is string {
  if (typeof executed !== "string") return false
  if (expected && typeof expected === "object") return decodeCodevalancheAgentDefaultChoice(expected) !== null && executed.trim().length > 0
  // An alias picked by name (`opus[1m]`) is Claude Code's to resolve, as in the terminal.
  if (isCodevalancheHarnessDefaultModelId(expected) || isCodevalancheClaudeCliModelAlias(expected)) return executed.trim().length > 0
  return executed === expected
}

/** `claude-opus-5-5[1m]` and `claude-opus-5-5` are one model: the suffix is Claude Code's context variant. */
function claudeCliBaseModelId(modelId: string): string {
  return modelId.replace(/\[[^\]]*\]$/, "")
}
