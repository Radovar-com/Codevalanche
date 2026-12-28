export type ModelRoutingDecisionReason =
  | "user_selected"
  | "manual_default"
  | "role_slot"
  | "preferred_default"
  | "policy_rank"
  /** A configured preferred default existed but was absent from the pool, so the choice was ranked without it. */
  | "configured_default_unavailable"
  /** Only in older saved run records. */
  | "no_enabled_candidates_default"

export type ModelRoutingPolicyId = "balanced" | "best_quality" | "local_first"

export type ModelFallbackAttemptOutcome =
  | "success"
  | "aborted"
  | "rate_limit"
  | "subscription_quota"
  | "schema_validation"
  | "network_timeout"
  | "provider_5xx"
  | "auth"
  | "cost_cap"
  | "unknown"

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
