import { getEnvironment } from '../config/environment.ts'
import { workspaceBudgetEnvironmentCandidates } from "./opaqueScopeKey.ts"

/**
 * The person's own workspace token budget -- ONE reading of it, used by the
 * run-time enforcement (`lib/agent/codevalancheWorkspaceTokenBudget.ts`), so
 * there is a single answer to what limit was configured.
 *
 * THERE IS NO DEFAULT. A workspace has a token budget only when the person set
 * one: `CODEVALANCHE_AI_WORKSPACE_TOKEN_BUDGET_<tenant>_<workspace>`, then
 * `..._<tenant>`, then the bare name (a limit that applies to each workspace on
 * its own). Nothing here, and nothing built on it, limits a workspace whose
 * person set nothing -- the product does not impose a cap on the harnesses it
 * fronts (owner decision 14 Jul 2026, docs/work-orders/WO-UNBOUNDED-USER-PROMPTS).
 */
export const WORKSPACE_TOKEN_BUDGET_ENV_PREFIX = "CODEVALANCHE_AI_WORKSPACE_TOKEN_BUDGET"

/** The share of the budget at which the person is warned before anything stops. */
export const WORKSPACE_TOKEN_BUDGET_WARN_RATIO = 0.8

export type WorkspaceAiTokenBudgetResolution = {
  /** The configured budget, or null when none is set (or the value is not usable). */
  tokens: number | null
  /** The environment name that supplied the value, or null when none did. */
  source: string | null
  /** Set when a name was set to something that is not a positive whole number of tokens. */
  invalidSource: string | null
}

export function resolveWorkspaceAiTokenBudget(input: {
  tenantId: string
  workspaceId: string
  env?: Readonly<Record<string, string | undefined>>
}): WorkspaceAiTokenBudgetResolution {
  const env = input.env ?? getEnvironment()
  const candidates = workspaceBudgetEnvironmentCandidates({
    prefix: WORKSPACE_TOKEN_BUDGET_ENV_PREFIX,
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
  })

  for (const key of candidates) {
    const raw = env[key]
    if (raw === undefined || raw.trim() === "") {
      continue
    }
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return {
        tokens: null,
        source: key,
        invalidSource: key,
      }
    }
    return {
      tokens: parsed,
      source: key,
      invalidSource: null,
    }
  }

  return {
    tokens: null,
    source: null,
    invalidSource: null,
  }
}
