import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import {
  getCodevalancheDesktopClaudeCliModelCapability,
} from "./codevalancheDesktopClaudeCliModels.ts"
import { CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT } from "./codevalancheDesktopClaudeCliLiveModels.ts"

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
  value: string | null | undefined,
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
