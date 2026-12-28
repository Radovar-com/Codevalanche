/**
 * Every state the recovery surface can be in, and the only transitions that
 * reach them. Pure: no I/O, no clock, no promises. The caller performs the work
 * and feeds the outcome back in.
 *
 * Two rules the rest of the feature leans on:
 *
 *   An action not in `availableActions` is REFUSED. Continue is withheld
 *   whenever a worker might still be alive, and this is where that is enforced
 *   -- a surface rendering a stale button cannot get past it.
 *
 *   Terminal states require the real outcome. There is no edge from "we asked
 *   it to stop" to `stopped`; only a verified stop gets there. Same for
 *   `resumed`. Everything else that could be mistaken for success has its own
 *   name: `resume_uncertain`, `stop_failed`, `stop_unverified`.
 *
 * The restored session -- project, conversation, unsent draft -- is carried
 * through every phase including the failures. Recovery going wrong must never
 * be what loses the user's text.
 */
import type {
  CodevalancheRecoveryActionId,
  CodevalancheInterruptedRunReport,
} from "./interruptedRunReport.ts"
import type {
  CodevalancheSessionSnapshot,
  CodevalancheSessionSnapshotDegradation,
} from "./sessionSnapshotContract.ts"
import type { CodevalancheSessionSnapshotLoad } from "./sessionSnapshotStore.ts"
import type { SessionRunStopOutcome } from "../../generated/contracts/workspace-routes/session-recovery.ts"

export type CodevalancheRecoveryPhase =
  | "inspecting"
  | "clean"
  | "interrupted"
  | "still_running"
  | "reviewing"
  | "resuming"
  | "resumed"
  | "resume_uncertain"
  | "resume_failed"
  | "stopping"
  | "stopped"
  | "stop_failed"
  | "stop_unverified"
  | "unrecoverable"
  | "dismissed"

type RecoveryNoticeReport = Pick<CodevalancheInterruptedRunReport, "runId" | "availableActions" | "disposition">

/** The verified stop as it was read: this machine only looks at it. */
type AsRead<Reply> = Reply extends unknown
  ? { readonly [Field in keyof Reply]: Reply[Field] extends (infer Row)[] ? readonly Row[] : Reply[Field] }
  : never
type SettledStop = AsRead<SessionRunStopOutcome>

type CodevalancheRecoveryResumeResult =
  | { readonly state: "performed" }
  | { readonly state: "already_performed" }
  | { readonly state: "uncertain"; readonly claimedAt: string }
  | { readonly state: "failed"; readonly reason: string }

export type CodevalancheSessionRecoveryState = {
  readonly phase: CodevalancheRecoveryPhase
  readonly snapshot: CodevalancheSessionSnapshot | null
  readonly snapshotSource: "current" | "previous" | null
  /** Why the snapshot is not the pristine current generation, if it is not. */
  readonly snapshotNotice: string | null
  readonly degraded: readonly CodevalancheSessionSnapshotDegradation[]
  readonly report: RecoveryNoticeReport | null
  readonly availableActions: readonly CodevalancheRecoveryActionId[]
  readonly stopSurvivors: Extract<SettledStop, { state: "stop_failed" }>["survivors"]
  readonly stopEscalatedToKill: boolean
  readonly error: string | null
}

export type CodevalancheSessionRecoveryEvent =
  | { readonly type: "snapshot_loaded"; readonly load: CodevalancheSessionSnapshotLoad }
  | { readonly type: "report_ready"; readonly report: RecoveryNoticeReport }
  | { readonly type: "action_requested"; readonly action: CodevalancheRecoveryActionId }
  | { readonly type: "resume_settled"; readonly result: CodevalancheRecoveryResumeResult }
  | { readonly type: "stop_settled"; readonly outcome: SettledStop }
  | { readonly type: "review_closed" }
  | { readonly type: "dismissed" }

/**
 * Phases that hold an OUTCOME the user has not acknowledged yet.
 *
 * A background refresh re-reads the report after every action, and without this
 * the refresh overwrites the phase with the run's current disposition. The
 * effect, seen in the packaged app: End run fails, the panel shows the failure
 * for an instant, the refresh lands, and it goes back to "Your last session was
 * interrupted" -- as if the user had never clicked anything. The reason the
 * stop failed is exactly what they needed to read.
 *
 * The report itself still updates; only the phase is held, until the user
 * dismisses or acts again.
 */
const OUTCOME_PHASES: ReadonlySet<CodevalancheRecoveryPhase> = new Set([
  "resumed",
  "resume_uncertain",
  "resume_failed",
  "stopped",
  "stop_failed",
  "stop_unverified",
  "dismissed",
])

export function createCodevalancheSessionRecoveryState(): CodevalancheSessionRecoveryState {
  return {
    phase: "inspecting",
    snapshot: null,
    snapshotSource: null,
    snapshotNotice: null,
    degraded: [],
    report: null,
    availableActions: [],
    stopSurvivors: [],
    stopEscalatedToKill: false,
    error: null,
  }
}

export function reduceCodevalancheSessionRecovery(
  state: CodevalancheSessionRecoveryState,
  event: CodevalancheSessionRecoveryEvent,
): CodevalancheSessionRecoveryState {
  switch (event?.type) {
    case "snapshot_loaded":
      return applySnapshotLoad(state, event.load)
    case "report_ready":
      return applyReport(state, event.report)
    case "action_requested":
      return applyAction(state, event.action)
    case "resume_settled":
      return applyResume(state, event.result)
    case "stop_settled":
      return applyStop(state, event.outcome)
    case "review_closed":
      return state.phase === "reviewing" ? restToDisposition(state) : state
    case "dismissed":
      return { ...state, phase: "dismissed", availableActions: [], error: null }
    default:
      // An event this build does not know is not a reason to drop the user's
      // restored session on the floor.
      return state
  }
}

function applySnapshotLoad(
  state: CodevalancheSessionRecoveryState,
  load: CodevalancheSessionSnapshotLoad,
): CodevalancheSessionRecoveryState {
  const loadedRunId = load.state === "loaded" || load.state === "recovered"
    ? load.snapshot.run?.runId ?? null
    : null
  // An action's outcome belongs to the run it acted on. Autosave may move the
  // durable snapshot to another run before the action's follow-up read lands.
  if ((state.snapshot?.run?.runId ?? null) !== loadedRunId) {
    state = createCodevalancheSessionRecoveryState()
  }
  if (load.state === "empty") {
    return { ...state, phase: "clean", snapshot: null, snapshotSource: null, availableActions: [] }
  }
  if (load.state === "corrupt") {
    return {
      ...state,
      phase: "unrecoverable",
      snapshot: null,
      snapshotSource: null,
      snapshotNotice: `${load.reason};${load.previousReason}`,
      availableActions: [],
    }
  }
  const preserveRecoveredDraft = OUTCOME_PHASES.has(state.phase)
    && state.snapshot?.run?.runId != null
    && state.snapshot.run.runId === load.snapshot.run?.runId
    && Boolean(state.snapshot.draft?.body)
    && !load.snapshot.draft?.body
  const snapshot = preserveRecoveredDraft
    ? { ...load.snapshot, draft: state.snapshot?.draft ?? null }
    : load.snapshot
  return {
    ...state,
    snapshot,
    snapshotSource: load.source,
    snapshotNotice: load.state === "recovered" ? load.reason : null,
    degraded: load.degraded,
  }
}

function applyReport(
  state: CodevalancheSessionRecoveryState,
  report: RecoveryNoticeReport,
): CodevalancheSessionRecoveryState {
  // A report arriving after the user already acted must not yank them back to
  // the prompt they just answered, nor erase the outcome of what they did.
  if (OUTCOME_PHASES.has(state.phase)) return { ...state, report }
  return {
    ...state,
    report,
    phase: phaseForDisposition(report),
    availableActions: report.availableActions,
  }
}

function applyAction(
  state: CodevalancheSessionRecoveryState,
  action: CodevalancheRecoveryActionId,
): CodevalancheSessionRecoveryState {
  if (!state.availableActions.includes(action)) {
    return { ...state, error: `action_not_available:${action}` }
  }
  if (action === "review_changes") {
    // Read-only: the other actions stay live behind the review.
    return { ...state, phase: "reviewing", error: null }
  }
  return {
    ...state,
    phase: action === "continue_safely" ? "resuming" : "stopping",
    // Nothing else may be started while work is in flight.
    availableActions: [],
    error: null,
  }
}

function applyResume(
  state: CodevalancheSessionRecoveryState,
  result: CodevalancheRecoveryResumeResult,
): CodevalancheSessionRecoveryState {
  if (state.phase !== "resuming") return state
  if (result.state === "performed" || result.state === "already_performed") {
    return { ...state, phase: "resumed", availableActions: [], error: null }
  }
  if (result.state === "uncertain") {
    // The work may have half-happened. Continuing again blindly is the one
    // thing that must not be offered; looking and stopping still are.
    return {
      ...state,
      phase: "resume_uncertain",
      availableActions: withoutContinue(state.report),
      error: null,
    }
  }
  return {
    ...state,
    phase: "resume_failed",
    availableActions: state.report?.availableActions ?? [],
    error: result.reason,
  }
}

function applyStop(
  state: CodevalancheSessionRecoveryState,
  outcome: SettledStop,
): CodevalancheSessionRecoveryState {
  // Once a stop has been verified, a late or duplicated message cannot
  // un-verify it. The process was observed gone; that fact does not expire.
  if (state.phase === "stopped") return state
  if (state.phase !== "stopping") return state

  if (outcome.state === "stopped") {
    return {
      ...state,
      phase: "stopped",
      stopEscalatedToKill: outcome.escalatedToKill,
      stopSurvivors: [],
      availableActions: [],
      error: null,
    }
  }
  if (outcome.state === "stop_failed") {
    return {
      ...state,
      phase: "stop_failed",
      stopSurvivors: outcome.survivors,
      // Retrying the stop is the obvious next move, so it stays offered.
      availableActions: withoutContinue(state.report),
      error: outcome.reason,
    }
  }
  return {
    ...state,
    phase: "stop_unverified",
    stopSurvivors: outcome.undetermined,
    availableActions: withoutContinue(state.report),
    error: outcome.reason,
  }
}

function restToDisposition(state: CodevalancheSessionRecoveryState): CodevalancheSessionRecoveryState {
  if (!state.report) return { ...state, phase: "inspecting" }
  return {
    ...state,
    phase: phaseForDisposition(state.report),
    availableActions: state.report.availableActions,
  }
}

function phaseForDisposition(report: RecoveryNoticeReport): CodevalancheRecoveryPhase {
  switch (report.disposition) {
    case "clean":
      return "clean"
    case "interrupted":
      return "interrupted"
    case "still_running":
      return "still_running"
    default:
      // ui-1141 (9 Nov 2026): `pending` (not readable yet) and `unknown` are
      // not a reason to show anything. The surface stays silent while the hook
      // asks again; a definite answer decides.
      return "inspecting"
  }
}

/**
 * Everything the report offered except Continue. Used after an outcome that
 * makes another blind resume unsafe -- an uncertain resume, a stop that could
 * not be confirmed -- without inventing actions the report never allowed.
 */
function withoutContinue(report: RecoveryNoticeReport | null): readonly CodevalancheRecoveryActionId[] {
  const offered = report?.availableActions ?? ["review_changes", "end_run"]
  return offered.filter((action) => action !== "continue_safely")
}
