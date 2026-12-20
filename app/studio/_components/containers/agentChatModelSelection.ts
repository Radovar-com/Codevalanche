import {
  coerceChatModelIntelligence,
  coerceChatModelOfferedIntelligence,
  getChatModelIntelligenceSet,
  getChatModelRequestReasoningEffort,
  toCodevalancheChatModelPolicyOption,
  type ChatModelIntelligenceLevel,
} from "../codevalancheChatModelPolicy.ts"
import type { CodevalancheChatModelOption } from "../CodevalancheStudioModelPicker.tsx"

export type AgentChatModelSelectionDecision = {
  model: CodevalancheChatModelOption | null
  modelId: string
  modelChoice: CodevalancheChatModelOption["modelChoice"] | undefined
  reasoningEffort: ChatModelIntelligenceLevel | null
  persistedReasoningEffort: ChatModelIntelligenceLevel | null
  shouldRecordNotice: boolean
}

export type AgentChatReasoningSelectionDecision = {
  reasoningEffort: ChatModelIntelligenceLevel
  shouldRecordNotice: boolean
}

export function applyAgentChatModelSelectionDecision(input: {
  decision: AgentChatModelSelectionDecision
  selectModelId: (modelId: string) => void
  setReasoningEffort: (reasoningEffort: ChatModelIntelligenceLevel | null) => void
  patchComposerDraft: (patch: {
    modelId: string
    modelChoice: CodevalancheChatModelOption["modelChoice"] | undefined
    reasoningEffort: ChatModelIntelligenceLevel | null
  }) => void
  recordNotice: (model: CodevalancheChatModelOption, reasoningEffort: ChatModelIntelligenceLevel) => void
}) {
  input.selectModelId(input.decision.modelId)
  input.setReasoningEffort(input.decision.reasoningEffort)
  input.patchComposerDraft({
    modelId: input.decision.modelId,
    modelChoice: input.decision.modelChoice,
    reasoningEffort: input.decision.persistedReasoningEffort,
  })
  if (input.decision.shouldRecordNotice && input.decision.model && input.decision.reasoningEffort) {
    input.recordNotice(input.decision.model, input.decision.reasoningEffort)
  }
}

export function selectAgentChatReasoningEffort(input: {
  level: ChatModelIntelligenceLevel
  availableLevels: ReadonlySet<ChatModelIntelligenceLevel>
  currentReasoning: ChatModelIntelligenceLevel | null
  hasSelectedModel: boolean
}): AgentChatReasoningSelectionDecision | null {
  if (!input.availableLevels.has(input.level)) return null
  return {
    reasoningEffort: input.level,
    shouldRecordNotice: input.hasSelectedModel && input.level !== input.currentReasoning,
  }
}

export function selectAgentChatModel(input: {
  modelId: string
  models: readonly CodevalancheChatModelOption[]
  currentModelId: string
  currentReasoning: ChatModelIntelligenceLevel | null
}): AgentChatModelSelectionDecision {
  const model = findAgentChatModel(input.models, input.modelId)
  // The level the person sees on the current model follows them to a model
  // that offers it; a model that does not falls back to its own default and
  // nothing is sent. The same model keeps its declared level even where the
  // control no longer offers it (a Codex Max stored before the Codex app's offer).
  const shownReasoning = coerceChatModelIntelligence(
    toCodevalancheChatModelPolicyOption(findAgentChatModel(input.models, input.currentModelId)),
    input.currentReasoning,
  )
  const reasoningEffort = (input.modelId === input.currentModelId ? coerceChatModelIntelligence : coerceChatModelOfferedIntelligence)(
    toCodevalancheChatModelPolicyOption(model),
    shownReasoning,
  )
  return {
    model,
    modelId: input.modelId,
    modelChoice: model?.modelChoice,
    reasoningEffort,
    persistedReasoningEffort: getChatModelRequestReasoningEffort(
      toCodevalancheChatModelPolicyOption(model),
      reasoningEffort,
    ) ?? null,
    shouldRecordNotice: Boolean(model) &&
      input.modelId !== input.currentModelId &&
      reasoningEffort !== null,
  }
}

export function selectAgentChatModelWithReasoning(input: {
  modelId: string
  level: ChatModelIntelligenceLevel
  models: readonly CodevalancheChatModelOption[]
  currentModelId: string
  currentReasoning: ChatModelIntelligenceLevel | null
}): AgentChatModelSelectionDecision | null {
  const model = findAgentChatModel(input.models, input.modelId)
  const policy = toCodevalancheChatModelPolicyOption(model)
  if (!getChatModelIntelligenceSet(policy).has(input.level)) return null
  return {
    model,
    modelId: input.modelId,
    modelChoice: model?.modelChoice,
    reasoningEffort: input.level,
    persistedReasoningEffort: getChatModelRequestReasoningEffort(policy, input.level) ?? null,
    shouldRecordNotice: Boolean(model) &&
      (input.modelId !== input.currentModelId || input.level !== input.currentReasoning),
  }
}

function findAgentChatModel(
  models: readonly CodevalancheChatModelOption[],
  modelId: string,
): CodevalancheChatModelOption | null {
  return models.find((model) => model.id === modelId) ?? null
}
