/**
 * PER-RUN LIMITS: THE PERSON'S CHOICE (UPF 1.5, review E1-BUDGET F3, 15 Oct 2026).
 *
 * The vocabulary the run owner, the Settings document and the conversation
 * share: the defaults, how a stored or exported value is read, and the warning
 * or stop line a run shows. Pure and dependency-free.
 *
 * OWNER LAW (#31, "no artificial barriers, 100% natural"; owner decision 17
 * Oct 2026): a run behaves like the native harness (Claude Code / Codex CLI)
 * with no extra limit of ours. So:
 *   - both limits are Off by default and Settings no longer shows them;
 *   - a value the old Settings rows wrote without the person changing it (the
 *     retired defaults, 10,000 steps / 200 million tokens) reads as Off too;
 *   - any other positive number already stored in settings.json is still
 *     honoured (warned at 80%, then stopped like Stop), and a higher limit, or
 *     Off, applies to a running run at once; a lower one from the next run.
 * `CODEVALANCHE_AGENT_RUN_MAX_STEPS` / `CODEVALANCHE_AGENT_RUN_MAX_TOKENS`, when
 * exported, still win over Settings (a positive integer, or `0`/`off`): an
 * operator's kill switch that needs no Settings write.
 */

export const CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS: {
  /** null: no step limit. */
  readonly maxSteps: number | null
  /** null: no token limit. */
  readonly maxTokens: number | null
  readonly warnRatio: number
} = Object.freeze({
  maxSteps: null,
  maxTokens: null,
  warnRatio: 0.8,
})

/**
 * The defaults the retired Settings rows showed and wrote into settings.json
 * (UPF 1.5 until 17 Oct 2026). A stored value equal to one of them was never a
 * choice the person can still see or change, so it reads as Off.
 */
export const CODEVALANCHE_AGENT_RUN_LIMIT_RETIRED_DEFAULTS = Object.freeze({
  maxSteps: 10_000,
  maxTokens: 200_000_000,
})

/** The run limits as Settings stores them (`composer.runMaxSteps` / `composer.runMaxTokens`): null is Off. */
export type CodevalancheAgentRunLimitSettings = {
  readonly runMaxSteps?: number | null
  readonly runMaxTokens?: number | null
}

/**
 * A stored Settings value: `null` is Off, a positive integer is a limit, except
 * the retired default of that limit (`retiredDefault`), which is Off; anything
 * else -- missing, a string, zero, a fraction -- is `fallback`.
 */
export function normalizeCodevalancheAgentRunLimitSetting(
  value: unknown,
  fallback: number | null,
  retiredDefault?: number,
): number | null {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return fallback
  return value === retiredDefault ? null : value
}

/**
 * A run-limit `budget.updated`, as the conversation shows it: which limit, how
 * far, and whether the run was stopped. Null for any other budget event.
 */
export type CodevalancheAgentRunLimitNote = {
  readonly metric: "steps" | "tokens"
  readonly severity: "warning" | "blocked"
  readonly current: number
  readonly limit: number
  /**
   * UPF S4: set when the note is the workspace's token budget (the one the
   * person set on the project, counted across its runs), not this run's own.
   */
  readonly scope?: "workspace"
}

export const CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS = Object.freeze({
  steps: "run.steps",
  tokens: "run.tokens",
})

/** UPF S4: the `budgetId` of the workspace token budget's lines in a run's journal. */
const CODEVALANCHE_WORKSPACE_TOKEN_BUDGET_ID = "workspace.tokens"

/**
 * What the conversation says for a `budget.updated`: a run-limit note, or the
 * workspace token budget's own warning or stop (UPF S4), so both are said in
 * the person's language. Null for any other budget event. The run's own limit
 * watch reads only `readCodevalancheAgentRunLimitNote`: a workspace line never
 * changes the run's limits.
 */
export function readCodevalancheAgentBudgetNote(payload: unknown): CodevalancheAgentRunLimitNote | null {
  const runNote = readCodevalancheAgentRunLimitNote(payload)
  if (runNote) return runNote
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  if ((payload as Record<string, unknown>).budgetId !== CODEVALANCHE_WORKSPACE_TOKEN_BUDGET_ID) return null
  const tokens = readCodevalancheAgentRunLimitNote({ ...payload, budgetId: CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS.tokens })
  return tokens ? { ...tokens, scope: "workspace" } : null
}

export function readCodevalancheAgentRunLimitNote(payload: unknown): CodevalancheAgentRunLimitNote | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  const metric = record.budgetId === CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS.steps ? "steps"
    : record.budgetId === CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS.tokens ? "tokens" : null
  const severity = record.severity === "warning" || record.severity === "blocked" ? record.severity : null
  const current = typeof record.current === "number" && Number.isFinite(record.current) ? record.current : null
  const limit = typeof record.limit === "number" && Number.isFinite(record.limit) ? record.limit : null
  return metric && severity && current !== null && limit !== null ? { metric, severity, current, limit } : null
}

