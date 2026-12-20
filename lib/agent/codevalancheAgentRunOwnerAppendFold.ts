import {
  collectCodevalancheAgentEventDegradations,
  type CodevalancheAgentEvent,
  type CodevalancheAgentRunState,
  type CodevalancheAgentRunStateDegradation,
} from "./codevalancheAgentPlatformKernel.ts"
import { foldCodevalancheAgentRunBudgetEvent, type CodevalancheRunBudgetState } from "./codevalancheAgentRunBudget.ts"

/**
 * Lot G — G1 (TR-05 🟠): A RUN NOTHING EVER DROVE IS CLOSED, NOT LEFT WORKING.
 *
 * A run the start admitted whose turn or drive never came -- the window closed
 * or reloaded, the service restarted during "Starting desktop agent..." --
 * stayed `running` with nothing behind it: the reconcile above acts only on a
 * turn that STARTED in a process that is gone, the background resumer drives
 * only usage-limit pauses, and the startup settlement waits a day. Its
 * conversation read as busy and every message queued there waited for it.
 *
 * Closed as failed ("it did not start in time", the stopped-or-timed-out
 * sentence) only when NOTHING ever started: no tool started or entered its
 * provider, every tool call still requested, no approval or question waiting,
 * no stop asked, no live worker (the caller's), and the run silent for the
 * grace. A live window sends the turn and the drive right after the start, and
 * the drive writes `tool.started` before its provider is entered, seconds
 * apart. 30 s, not 2 min (3 Nov 2026): a message whose turn never came sat
 * "working" 2 to 5 minutes before it failed (run_cdb016da 304 s, run_59e6532c
 * 139 s); the usage-limit check that once hashed the project before every turn
 * is gone since live register #26.
 */
export const CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON = "codevalanche_agent_run_start_timed_out"
export const CODEVALANCHE_AGENT_RUN_START_GRACE_MS = 30_000

// Lot G — G1 (TR-05)
export function isCodevalancheAgentRunNeverStartedPastGrace(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[],
  now: string,
): boolean {
  if (state.status !== "running" || state.cancelRequested) return false
  if (state.pendingApprovalIds.length > 0 || state.pendingUserQuestion) return false
  if (!state.toolCalls.every((toolCall) => toolCall.status === "requested")) return false
  if (events.some((event) => event.kind === "tool.started" || event.kind === "tool.provider_entered")) return false
  const lastEventAtMs = Date.parse(events.at(-1)?.ts ?? "")
  const nowMs = Date.parse(now)
  return Number.isFinite(lastEventAtMs) && Number.isFinite(nowMs)
    && nowMs - lastEventAtMs >= CODEVALANCHE_AGENT_RUN_START_GRACE_MS
}

export function findCodevalancheAgentTerminalEvent(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentEvent | undefined {
  return events.find(isCodevalancheAgentTerminalEvent)
}

function isCodevalancheAgentTerminalEvent(event: CodevalancheAgentEvent): boolean {
  return event.kind === "run.finished" || event.kind === "run.failed" || event.kind === "run.cancelled"
}

/**
 * The run's history as the append funnel reads it, folded one event at a time
 * (lane C7). Each field is exactly what the whole-run walk it replaces
 * answered for the same events, in the same order:
 *
 *  - `length`: `events.length` (the next seq is `length + 1`);
 *  - `terminal`: the FIRST terminal event (`findCodevalancheAgentTerminalEvent`);
 *  - `degradations`: `collectCodevalancheAgentEventDegradations(events)`;
 *  - `cancelRequests`: how many `run.cancel.requested` (the cancel epoch);
 *  - `budgetSnapshotEventSeq`: the seq of the LAST `budget.updated`, any version;
 *  - `budget`: `readCodevalancheAgentRunBudgetExhausted`'s fold (v1 events only);
 *  - `latestOperationByToolCallId`: the `operation` of the last `tool.*` event
 *    that carries one, per tool call, still unparsed -- parsed when read, as before;
 *  - `runContractRequired`: the first event's `runtimeContractVersion === 1`.
 */
export type CodevalancheAgentRunAppendFold = {
  runId: string | null
  length: number
  first: CodevalancheAgentEvent | null
  last: CodevalancheAgentEvent | null
  runContractRequired: boolean
  terminal: CodevalancheAgentEvent | undefined
  degradations: CodevalancheAgentRunStateDegradation[]
  cancelRequests: number
  budgetSnapshotEventSeq: number | null
  budget: CodevalancheRunBudgetState | null
  latestOperationByToolCallId: Map<string, unknown>
}

export function createCodevalancheAgentRunAppendFold(runId: string | null): CodevalancheAgentRunAppendFold {
  return {
    runId,
    length: 0,
    first: null,
    last: null,
    runContractRequired: false,
    terminal: undefined,
    degradations: [],
    cancelRequests: 0,
    budgetSnapshotEventSeq: null,
    budget: null,
    latestOperationByToolCallId: new Map(),
  }
}

export function foldCodevalancheAgentRunAppendEvent(fold: CodevalancheAgentRunAppendFold, event: CodevalancheAgentEvent): void {
  if (fold.length === 0) {
    fold.first = event
    fold.runContractRequired = (event.payload as { runtimeContractVersion?: unknown } | null | undefined)
      ?.runtimeContractVersion === 1
  }
  fold.length += 1
  fold.last = event
  if (!fold.terminal && isCodevalancheAgentTerminalEvent(event)) fold.terminal = event
  for (const degraded of collectCodevalancheAgentEventDegradations([event])) fold.degradations.push(degraded)
  if (event.kind === "run.cancel.requested") fold.cancelRequests += 1
  if (event.kind === "budget.updated") fold.budgetSnapshotEventSeq = event.seq ?? null
  fold.budget = foldCodevalancheAgentRunBudgetEvent(fold.budget, event)
  if (typeof event.kind === "string" && event.kind.startsWith("tool.")) {
    const payload = event.payload as { toolCallId?: unknown; operation?: unknown } | null
    if (typeof payload?.toolCallId === "string" && payload.operation !== undefined) {
      fold.latestOperationByToolCallId.set(payload.toolCallId, payload.operation)
    }
  }
}

/**
 * Is what the store answers now the history this fold has read, plus maybe
 * more? The journal only ever grows, so the first and the last event folded
 * standing where they stood is the check. Either the same record (a store that
 * hands out its frozen records) or the same event re-read (a store that hands
 * out copies, or a cache that re-read the journal). Anything else -- a shorter
 * history, a different event in either place -- is not an extension, and the
 * fold starts again from the first event.
 */
export function isCodevalancheAgentRunAppendFoldPrefixOf(
  fold: CodevalancheAgentRunAppendFold,
  events: readonly CodevalancheAgentEvent[],
): boolean {
  if (events.length < fold.length) return false
  if (fold.length === 0) return true
  return isSameCodevalancheAgentEvent(events[0]!, fold.first!)
    && isSameCodevalancheAgentEvent(events[fold.length - 1]!, fold.last!)
}

function isSameCodevalancheAgentEvent(left: CodevalancheAgentEvent, right: CodevalancheAgentEvent): boolean {
  return left === right || (
    left.runId === right.runId
    && left.seq === right.seq
    && left.kind === right.kind
    && left.ts === right.ts
    && left.payloadV === right.payloadV
    && left.v === right.v
  )
}

export function hasUnsettledTerminalExec(state: CodevalancheAgentRunState): boolean {
  return state.toolCalls.some((toolCall) =>
    toolCall.capabilityId === "terminal.exec" &&
    (toolCall.status === "requested" || toolCall.status === "running")
  )
}
