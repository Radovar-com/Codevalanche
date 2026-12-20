/**
 * Antigravity under Google's consumer terms (23 Nov 2026), the TypeScript
 * mirror of `ANTIGRAVITY_CONSUMER_TOS_STRICT` in
 * `desktop/native/rust/codevalanche-ai-connections/src/antigravity_policy.rs`.
 * Flip both together: `true` keeps Antigravity as the person's own `agy`,
 * alone (no limits reading, no handoff into it, Gemini models only).
 */
export const ANTIGRAVITY_CONSUMER_TOS_STRICT = true

/**
 * 5 Dec 2026: Google's revised terms allow the unmodified CLI headless from
 * another harness, so the limits card may ask the person's own
 * `agy -p /quota` while the person has it open (no background polling, no
 * sign-in token). Mirror of `ANTIGRAVITY_LIMITS_VIA_OWN_CLI` in Rust.
 */
export const ANTIGRAVITY_LIMITS_VIA_OWN_CLI = true

/** True when the app may show Antigravity's limits, read through the person's own `agy`. */
export function antigravityLimitsReadable(): boolean {
  return ANTIGRAVITY_LIMITS_VIA_OWN_CLI || !ANTIGRAVITY_CONSUMER_TOS_STRICT
}

/** Antigravity's admitted agent id (`agy acp`). */
export const ANTIGRAVITY_AGENT_ID = "dedicated:antigravity"

function isAntigravityAgent(agentId: string | null | undefined): boolean {
  return agentId === ANTIGRAVITY_AGENT_ID || agentId === "antigravity"
}

/** True when the switch is on and this agent is Antigravity. */
export function antigravityRestricted(agentId: string | null | undefined): boolean {
  return ANTIGRAVITY_CONSUMER_TOS_STRICT && isAntigravityAgent(agentId)
}

/** Under the switch only Gemini models run through Antigravity; the agent's default stays. */
export function antigravityModelAllowed(modelId: string | null | undefined): boolean {
  if (!ANTIGRAVITY_CONSUMER_TOS_STRICT) return true
  const id = (modelId ?? "").trim().toLowerCase()
  if (!id) return true
  const last = id.split("/").pop() ?? id
  const bare = last.startsWith("acp:") ? last.slice(4) : last
  return bare.startsWith("gemini") || bare.includes("gemini-") || bare.startsWith("orchestrator")
}
