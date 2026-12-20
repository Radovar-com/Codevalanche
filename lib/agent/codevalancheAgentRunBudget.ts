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

/**
 * `replayCodevalancheAgentRun(events).budget.exhausted`, without replaying the
 * run.
 *
 * WHY IT EXISTS. The run owner stamps a budget verdict on every tool lifecycle
 * event, `tool.stdout` included, and it used to get that verdict by replaying
 * the WHOLE run: one full reduction per streamed chunk, so a run's cost grew
 * with the square of its length. Measured on the owner's 24 Sep 2026 run
 * (Sample Travel - West, 2,669 events): the replay alone was 43 ms per chunk at
 * the end of the run, the answer's deltas arrived faster than that, and every
 * route of the app — the queue, the running list, the run's own events — waited
 * 12-22 s behind it.
 *
 * WHY IT IS EXACT. The reducer touches `budget` in one place: a known-kind
 * `budget.updated` event with `payloadV === 1` is folded through
 * `reduceCodevalancheRunBudgetState`; any other version is recorded as degraded
 * and never folded, and no other kind reads or writes the budget. This applies
 * the same fold to the same events and nothing else.
 */
export function readCodevalancheAgentRunBudgetExhausted(events: readonly CodevalancheAgentEvent[]): boolean {
  let state: CodevalancheRunBudgetState | null = null
  for (const event of events) state = foldCodevalancheAgentRunBudgetEvent(state, event)
  return state?.exhausted ?? false
}

/**
 * One step of the fold above, for a caller that keeps the state between
 * events (lane C7, 25 Sep 2026: the run owner folds each event once instead
 * of re-reading the whole run per streamed chunk). `null` is "no v1
 * `budget.updated` seen yet"; its verdict is "not exhausted".
 */
export function foldCodevalancheAgentRunBudgetEvent(
  state: CodevalancheRunBudgetState | null,
  event: CodevalancheAgentEvent,
): CodevalancheRunBudgetState | null {
  if (event.kind !== "budget.updated" || event.payloadV !== 1) return state
  return reduceCodevalancheRunBudgetState(state ?? createEmptyCodevalancheRunBudgetState(), event)
}

export function reduceCodevalancheRunBudgetState(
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

export function cloneCodevalancheRunBudgetState(state: CodevalancheRunBudgetState): CodevalancheRunBudgetState {
  return {
    entries: state.entries.map((entry) => ({ ...entry })),
    exhausted: state.exhausted,
    blockingReasons: [...state.blockingReasons],
  }
}
