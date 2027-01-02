/**
 * THE RUN-LIMIT LINES OF OLD CONVERSATIONS.
 *
 * Until 17 Oct 2026 a run could carry a step or token limit, and its journal
 * says when one was close or reached. The settings, their environment variables
 * and the code that counted are gone (owner decision: no limit of ours on a
 * run); what stays reads those kept `budget.updated` lines, so an old
 * conversation opens as it did. Pure and dependency-free.
 */

/**
 * A run-limit `budget.updated`, as the conversation shows it: which limit, how
 * far, and whether it was reached. Null for any other budget event.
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
 * the person's language. Null for any other budget event.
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

