/**
 * The failure codes a run ends with when the provider refused it for a usage
 * limit: the `Limit` rows of the engine's `runtime/failure_classes.rs`
 * (kept equal by `tests/limits/codevalanche-usage-limit-codes-match-engine.test.mts`),
 * and the code older Codex runs stored.
 */
const USAGE_LIMIT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "codex_cli_rate_limited",
  "codex_cli_usage_limit_reached",
  "claude_cli_rate_limited",
  "claude_cli_provider_rate_limited",
  "subscription_quota_exhausted",
  "agent_usage_limit_reached",
])

export function isCodevalancheUsageLimitFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && USAGE_LIMIT_FAILURE_CODES.has(code)
}
