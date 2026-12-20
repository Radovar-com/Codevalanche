import type { CodevalancheAgentRunStatus } from "./codevalancheAgentPlatformKernel.ts"

/**
 * P10 (execuția 36): every run status, and the statuses the run may move to next.
 *
 * This is the list the engine's own transition code obeys: the kernel reducer
 * (`applyCodevalancheChatKernelEvent`, mirrored by `kernel.rs`) folding a journal
 * the log validator (`codevalancheAgentEventLogValidation.ts`, mirrored by
 * `kernel_validation.rs`) accepts. `tests/agents/codevalanche-run-status-transitions.test.mts`
 * walks every journal it can build from the event catalogue and checks that each
 * status change it sees is listed here, and that each listed change happens.
 *
 * A terminal status has an EMPTY list: once the run is cancelled, finished or
 * failed, nothing moves it again (`terminal` in `codevalancheAgentRunStatusTable.ts`).
 * Staying in the same status is not a transition and is never listed.
 *
 * The `satisfies` makes a status added to the union without a row a compile error.
 */
export const CODEVALANCHE_AGENT_RUN_STATUS_TRANSITIONS = {
  idle: ["running"],
  running: ["waiting_approval", "waiting_user_input", "interrupted", "cancel_requested", "finished", "failed"],
  /** A gate can open on another gate (an approval and a question of the same turn) or be cut off. */
  waiting_approval: ["running", "waiting_user_input", "interrupted", "cancel_requested", "failed", "finished"],
  waiting_user_input: ["running", "waiting_approval", "interrupted", "cancel_requested", "failed", "finished"],
  /** The person's Continue or Repeat resumes it; a Stop still ends it. */
  interrupted: ["running", "waiting_approval", "waiting_user_input", "cancel_requested", "cancelled", "failed", "finished"],
  /** A landed Stop only ends: never back to work or to a question (the app may still lose it first). */
  cancel_requested: ["interrupted", "cancelled", "failed"],
  cancelled: [],
  finished: [],
  failed: [],
} as const satisfies Record<CodevalancheAgentRunStatus, readonly CodevalancheAgentRunStatus[]>

/** True when the run may move from `from` to `to`; staying put is always allowed. */
export function isCodevalancheAgentRunTransitionAllowed(from: CodevalancheAgentRunStatus, to: CodevalancheAgentRunStatus): boolean {
  if (from === to) return true
  return (CODEVALANCHE_AGENT_RUN_STATUS_TRANSITIONS[from] as readonly CodevalancheAgentRunStatus[]).includes(to)
}
