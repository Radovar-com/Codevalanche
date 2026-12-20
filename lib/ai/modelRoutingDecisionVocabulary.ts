/**
 * The decision-card vocabulary, in one place.
 *
 * Every list below used to exist twice: once as a TypeScript union the routing
 * engine produces, and once as a hand-copied zod enum the persistence schemas
 * validate against. TypeScript erases at runtime, so nothing connected the two
 * — adding a reason to the engine and forgetting the schema produces a ledger
 * write that rejects a value production code had just created. On the
 * automations path that lands twice (the pre-loop decision stamp and the
 * terminal write), and the run strands as `running` until a later tick
 * reconciles it. Deriving the union FROM the tuple the schema uses makes that
 * drift unrepresentable rather than merely unlikely.
 *
 * This module deliberately imports nothing: it is shared by server-only
 * runtime code and by schema modules that must stay cheap to import.
 */

export const MODEL_ROUTING_DECISION_REASONS = [
  "user_selected",
  "manual_default",
  "role_slot",
  "preferred_default",
  "policy_rank",
  /**
   * A configured preferred default existed but was absent from the gated pool,
   * so the engine ranked without it. The override is typed and the explanation
   * names the unavailable default, so operator/user receipts expose it instead
   * of reading byte-identically to "no preference" (PR-0031).
   */
  "configured_default_unavailable",
  /** Retained only so historical persisted run records remain readable. */
  "no_enabled_candidates_default",
] as const

export type ModelRoutingDecisionReason = typeof MODEL_ROUTING_DECISION_REASONS[number]

export const MODEL_ROUTING_POLICY_IDS = ["balanced", "best_quality", "local_first"] as const

export type ModelRoutingPolicyId = typeof MODEL_ROUTING_POLICY_IDS[number]

export const PROVIDER_FAILURE_CLASSES = [
  "aborted",
  "rate_limit",
  "subscription_quota",
  "schema_validation",
  "network_timeout",
  "provider_5xx",
  "auth",
  "cost_cap",
  "unknown",
] as const

export type ProviderFailureClass = typeof PROVIDER_FAILURE_CLASSES[number]

export const MODEL_FALLBACK_ATTEMPT_OUTCOMES = ["success", ...PROVIDER_FAILURE_CLASSES] as const

export type ModelFallbackAttemptOutcome = typeof MODEL_FALLBACK_ATTEMPT_OUTCOMES[number]
