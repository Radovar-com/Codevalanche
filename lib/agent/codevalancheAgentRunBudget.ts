import type {
  CodevalancheAgentBudgetUpdatedPayload,
  CodevalancheAgentEvent,
  CodevalancheRunBudgetState,
} from "./codevalancheAgentPlatformKernel.ts"

export type { CodevalancheRunBudgetState } from "./codevalancheAgentWireTypes.ts"

export function createEmptyCodevalancheRunBudgetState(): CodevalancheRunBudgetState {
  return {
    entries: [],
    exhausted: false,
    blockingReasons: [],
  }
}

export function reduceCodevalancheRunBudget(events: readonly CodevalancheAgentEvent[]): CodevalancheRunBudgetState {
  return events.reduce(
    (state, event) => reduceCodevalancheRunBudgetState(state, event),
    createEmptyCodevalancheRunBudgetState(),
  )
}

function reduceCodevalancheRunBudgetState(
  state: CodevalancheRunBudgetState,
  event: CodevalancheAgentEvent,
): CodevalancheRunBudgetState {
  if (event.kind !== "budget.updated") return cloneCodevalancheRunBudgetState(state)
  const payload = event.payload as CodevalancheAgentBudgetUpdatedPayload
  const exhausted = payload.severity === "blocked" ||
    (typeof payload.limit === "number" && payload.current >= payload.limit)
  const entry = { ...payload, exhausted }
  const entries = [
    ...state.entries.filter((item) => item.budgetId !== payload.budgetId),
    entry,
  ]
  const blockingReasons = entries
    .filter((item) => item.exhausted)
    .map((item) => item.message || `${item.metric} budget ${item.budgetId} exhausted`)

  return {
    entries,
    exhausted: blockingReasons.length > 0,
    blockingReasons,
  }
}

function cloneCodevalancheRunBudgetState(state: CodevalancheRunBudgetState): CodevalancheRunBudgetState {
  return {
    entries: state.entries.map((entry) => ({ ...entry })),
    exhausted: state.exhausted,
    blockingReasons: [...state.blockingReasons],
  }
}
