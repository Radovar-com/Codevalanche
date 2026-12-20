import type { CodevalancheAgentApprovalPayload } from "./codevalancheAgentPlatformKernel.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"

/**
 * #56 (owner, 11 Oct 2026): the harness's own "don't ask again" answer, as the
 * approval card may offer it. Present only when the harness offered one for
 * this request; `rules` are the lines Claude Code would remember (none for
 * Codex's session-wide answer). Codevalanche stores nothing: the grant goes to
 * the harness that asked.
 */
export type CodevalancheAgentStudioAllowAlways = {
  scope: "session" | "persistent"
  rules: string[]
}

const MAX_RULES = 9
const MAX_RULE_LENGTH = 200

/** Validated rather than trusted: a known scope, and bounded, redacted rule lines. */
export function readCodevalancheAgentStudioAllowAlways(
  nativeRequest: CodevalancheAgentApprovalPayload["nativeRequest"] | undefined,
): CodevalancheAgentStudioAllowAlways | null {
  const offer: unknown = nativeRequest?.allowAlways
  if (typeof offer !== "object" || offer === null || Array.isArray(offer)) return null
  const { scope, rules } = offer as { scope?: unknown; rules?: unknown }
  if (scope !== "session" && scope !== "persistent") return null
  const lines = Array.isArray(rules)
    ? rules
      .filter((rule): rule is string => typeof rule === "string" && rule.trim().length > 0)
      .slice(0, MAX_RULES)
      .map((rule) => redactCodevalancheAgentStudioProjectionText(rule.trim().slice(0, MAX_RULE_LENGTH)))
    : []
  return { scope, rules: lines }
}
