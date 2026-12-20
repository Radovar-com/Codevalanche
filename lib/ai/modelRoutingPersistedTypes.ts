import type {
  ModelFallbackAttemptOutcome,
  ModelRoutingDecisionReason,
  ModelRoutingPolicyId,
} from "./modelRoutingDecisionVocabulary.ts"

type ModelFallbackAttempt = {
  modelId: string
  outcome: ModelFallbackAttemptOutcome
}

export type AgentLoopModelRoutingMetadata = {
  reason: ModelRoutingDecisionReason
  policy: ModelRoutingPolicyId
  explanation: string
  fallbackChain: string[]
  manifestVersion: number
  attempts?: ModelFallbackAttempt[]
  executedModelId?: string
}
