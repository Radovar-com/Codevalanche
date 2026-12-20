import type {
  CodevalancheAgentRecoveryDecision,
  CodevalancheAgentRunState,
  CodevalancheAgentRunStatus,
  CodevalancheAgentUserQuestionProjection,
} from "./codevalancheAgentPlatformKernel.ts"

/**
 * E1 (F01, 9 Oct 2026): A RUN'S CONTROL, FOR A READER ALREADY AT THE HEAD OF
 * ITS LOG.
 *
 * The cursor read (`GET .../events?afterSeq=N`, Lot C — C7) sends only the
 * events after the cursor, and the run's WHOLE state beside them. A view that
 * follows a run asks every 5 s, so with nothing new it was still sent the whole
 * state again: 1,144,005 bytes for a run with ~1 MB of output (the owner's
 * probe, `_research/deep-architecture-20261009`), and more as the run grows.
 *
 * The state is folded from the run's log and nothing else, and that log is
 * append-only: the state at a given last seq is always the same. A reader that
 * already holds the state at its cursor asks `projection=control`, and when
 * nothing came after the cursor the answer carries THIS instead of the state:
 * what decides whether anything must be done, sized by the run's pending
 * decisions, never by its history. The reader compares it with the state it
 * holds, and reads the state whole (the old request) when they differ.
 *
 * NOT A SUBSTITUTE FOR THE STATE. Nothing is built from a control answer: the
 * projection, the diff and its apply, the recovery choices and the cards are
 * built from the held state, which the control only proves current. Any answer
 * with new events, and any request without `projection=control`, carries the
 * whole state exactly as before.
 */
const CODEVALANCHE_AGENT_RUN_CONTROL_PROJECTION = "control"
export type CodevalancheAgentRunEventsProjection = typeof CODEVALANCHE_AGENT_RUN_CONTROL_PROJECTION

/** The run's log at an answer: how many events, and the last seq (the cursor). */
export type CodevalancheAgentRunControlRevision = { eventCount: number; lastSeq: number }

export type CodevalancheAgentRunControlProjection = {
  /** The shape's version: a reader that does not know it reads the whole state. */
  v: 1
  runId: string | null
  status: CodevalancheAgentRunStatus
  revision: CodevalancheAgentRunControlRevision
  /** Which try this is: the run it retries, its tool calls so far, and those not yet settled. */
  attempt: { retryOfRunId: string | null; toolCalls: number; unsettledToolCallIds: string[] }
  /** What waits on a person or a decision. */
  pending: {
    approvalIds: string[]
    userQuestion: { requestId: string; toolCallId: string; status: CodevalancheAgentUserQuestionProjection["status"] } | null
    externalDiffApprovalIds: string[]
    recovery: { uncertainToolCallId: string; lastDecision: CodevalancheAgentRecoveryDecision | null; handoffRunId: string | null } | null
  }
  cancelRequested: boolean
  terminal: boolean
  finishedAt: string | null
  failedReason: string | null
  /** Events this build could not fully read: a non-zero count means the state is partial. */
  degradedEvents: number
}

const TERMINAL_STATUSES: ReadonlySet<CodevalancheAgentRunStatus> = new Set(["finished", "failed", "cancelled"])

/** The revision of a run's log as read: its event count and its last seq (0 for none). */
export function readCodevalancheAgentRunControlRevision(events: readonly { seq: number }[]): CodevalancheAgentRunControlRevision {
  return { eventCount: events.length, lastSeq: events.at(-1)?.seq ?? 0 }
}

export function buildCodevalancheAgentRunControlProjection(
  state: CodevalancheAgentRunState,
  revision: CodevalancheAgentRunControlRevision,
): CodevalancheAgentRunControlProjection {
  const question = state.pendingUserQuestion
  const recovery = state.recovery
  return {
    v: 1,
    runId: state.runId,
    status: state.status,
    revision: { eventCount: revision.eventCount, lastSeq: revision.lastSeq },
    attempt: {
      retryOfRunId: state.retryOfRunId,
      toolCalls: state.toolCalls.length,
      unsettledToolCallIds: state.toolCalls
        .filter((call) => call.status === "requested" || call.status === "running" || call.status === "needs_verification")
        .map((call) => call.toolCallId),
    },
    pending: {
      approvalIds: [...state.pendingApprovalIds],
      userQuestion: question ? { requestId: question.requestId, toolCallId: question.toolCallId, status: question.status } : null,
      externalDiffApprovalIds: state.externalDiffDecisions
        .filter((decision) => decision.status === "requested")
        .map((decision) => decision.approvalId),
      recovery: recovery
        ? { uncertainToolCallId: recovery.uncertainToolCallId, lastDecision: recovery.lastDecision, handoffRunId: recovery.handoffRunId ?? null }
        : null,
    },
    cancelRequested: state.cancelRequested,
    terminal: TERMINAL_STATUSES.has(state.status),
    finishedAt: state.finishedAt,
    failedReason: state.failedReason,
    degradedEvents: state.degradedEvents.length,
  }
}

/**
 * True only when `control` is exactly what `state` shows at `revision`: the
 * same build of this projection, field for field. Anything else -- another
 * version, another status, a decision the held state does not know -- is
 * false, and the reader takes the whole state.
 */
export function isCodevalancheAgentRunControlOf(
  control: unknown,
  state: CodevalancheAgentRunState,
  revision: CodevalancheAgentRunControlRevision,
): boolean {
  if (!control || typeof control !== "object" || (control as { v?: unknown }).v !== 1) return false
  return JSON.stringify(control) === JSON.stringify(buildCodevalancheAgentRunControlProjection(state, revision))
}
