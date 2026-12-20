import type { TargetExecutionSnapshot } from "./codevalancheProjectsContracts.ts"
import { CodevalancheProjectsError } from "./codevalancheProjectsErrors.ts"

/** Task presentation and decisions, separate from native run/transport states. */
export type ProjectsTaskState = "queued" | "working" | "waiting_on_you" | "checking" | "verified"
  | "done_not_verified" | "reopened" | "rechecking" | "accepted_by_you" | "stopped" | "error_retrying"
export type ProjectsTaskActor = { kind: "coordinator" | "worker" | "human" | "application"; id?: string }
type ProjectsTaskOwner = {
  threadId: string; conversationId: string; modelId?: string
  modelChoice?: TargetExecutionSnapshot["modelChoice"]; effort?: TargetExecutionSnapshot["effort"]
}
export type ProjectsTaskChangedFile = { path: string; additions?: number; deletions?: number; version?: string }
export type ProjectsTaskCheck = {
  id: string; assignmentRevision: number; criterion: string; verdict: "passed" | "failed" | "unavailable"
  summary: string; outcomeRefs: readonly string[]
}
export type ProjectsTaskRecord = {
  revision: number; state: ProjectsTaskState; title: string; owner: ProjectsTaskOwner; criterion: string
  summary: string; roundCount: number; automaticReopenCount: number; changedFiles: readonly ProjectsTaskChangedFile[]
  unreadByUser: Readonly<Record<string, boolean>>; checks: readonly ProjectsTaskCheck[]; updatedAt: string
  reopenNote?: string; reopenedBy?: { kind: "coordinator" | "human"; id?: string }
  acceptedBy?: { kind: "human"; id: string }; stoppedBy?: { kind: "human" | "coordinator"; id?: string }
  pendingHumanDecision?: { decisionId: string; assignmentRevision: number; reason: string; options: readonly ["try_other_model", "stop"] }
}
/** Structural input avoids a dependency on the journal's assignment reducer. */
type ProjectsTaskAssignment = {
  assignmentId: string; threadId: string; revision: number; verificationCriterion: string
}
export type ProjectsTaskAction =
  | { kind: "start" }
  | { kind: "native_completed"; assignmentRevision: number; outcomeRef?: string }
  | { kind: "check"; checkId: string; assignmentRevision: number; criterion: string; verdict: ProjectsTaskCheck["verdict"]
      summary: string; outcomeRefs: readonly string[]; changedFiles?: readonly ProjectsTaskChangedFile[] }
  | { kind: "reopen"; note: string }
  | { kind: "accept_as_is" | "verify_again" | "skip" | "mark_unread" | "mark_read" }
  | { kind: "stop"; reason?: string }
  | { kind: "artifacts_changed"; changedFiles: readonly ProjectsTaskChangedFile[] }
  | { kind: "error_retrying" | "waiting_on_you"; reason: string }
type ProjectsTaskTransition = {
  task: ProjectsTaskRecord
  followup?: { kind: "check_failed" | "human_reopen"; instructions: string; conversationId: string }
}

function text(value: unknown, code: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new CodevalancheProjectsError(code)
}
function actorRequired(actor: ProjectsTaskActor, ...kinds: ProjectsTaskActor["kind"][]) {
  if (!kinds.includes(actor.kind)) throw new CodevalancheProjectsError("projects_task_actor_required")
  if (actor.kind === "human") text(actor.id, "projects_task_human_identity_required")
}
function assignmentValid(assignment: ProjectsTaskAssignment) {
  text(assignment.assignmentId, "projects_task_assignment_invalid")
  text(assignment.threadId, "projects_task_assignment_invalid")
  text(assignment.verificationCriterion, "projects_task_criterion_required")
  if (!Number.isSafeInteger(assignment.revision) || assignment.revision < 1) throw new CodevalancheProjectsError("projects_task_assignment_invalid")
}
function files(values: readonly ProjectsTaskChangedFile[]): ProjectsTaskChangedFile[] {
  if (!Array.isArray(values) || values.length > 256) throw new CodevalancheProjectsError("projects_task_changed_files_invalid")
  const seen = new Set<string>()
  return values.map(value => {
    text(value.path, "projects_task_changed_files_invalid")
    if (seen.has(value.path)) throw new CodevalancheProjectsError("projects_task_changed_files_invalid")
    seen.add(value.path)
    for (const key of ["additions", "deletions"] as const) {
      if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key]! < 0)) throw new CodevalancheProjectsError("projects_task_changed_files_invalid")
    }
    if (value.version !== undefined) text(value.version, "projects_task_changed_files_invalid")
    return { ...value }
  })
}
function stateRequired(task: ProjectsTaskRecord, ...states: ProjectsTaskState[]) {
  if (!states.includes(task.state)) throw new CodevalancheProjectsError("projects_task_transition_invalid")
}
function sameCheck(left: ProjectsTaskCheck, right: ProjectsTaskCheck): boolean {
  return left.id === right.id && left.assignmentRevision === right.assignmentRevision && left.criterion === right.criterion
    && left.verdict === right.verdict && left.summary === right.summary
    && left.outcomeRefs.length === right.outcomeRefs.length && left.outcomeRefs.every((ref, index) => ref === right.outcomeRefs[index])
}

export function createProjectsTaskRecord(input: {
  assignment: ProjectsTaskAssignment; title: string; owner: ProjectsTaskOwner; actor: ProjectsTaskActor; now: string
}): ProjectsTaskRecord {
  actorRequired(input.actor, "coordinator")
  assignmentValid(input.assignment)
  text(input.title, "projects_task_title_required")
  text(input.owner.conversationId, "projects_task_owner_invalid")
  if (input.owner.threadId !== input.assignment.threadId) throw new CodevalancheProjectsError("projects_task_owner_invalid")
  text(input.now, "projects_task_time_required")
  return { revision: 1, state: "queued", title: input.title.trim(), owner: structuredClone(input.owner),
    criterion: input.assignment.verificationCriterion, summary: "", roundCount: 0, automaticReopenCount: 0,
    changedFiles: [], unreadByUser: {}, checks: [], updatedAt: input.now }
}

/** The caller validates native evidence and commits the returned metadata with its existing journal CAS. */
export function transitionProjectsTaskRecord(input: {
  assignment: ProjectsTaskAssignment; task: ProjectsTaskRecord; expectedTaskRevision: number
  actor: ProjectsTaskActor; action: ProjectsTaskAction; now: string
}): ProjectsTaskTransition {
  const { assignment, task, actor, action } = input
  assignmentValid(assignment)
  if (task.owner.threadId !== assignment.threadId) throw new CodevalancheProjectsError("projects_task_owner_invalid")
  if (input.expectedTaskRevision !== task.revision) throw new CodevalancheProjectsError("projects_task_revision_stale")
  text(input.now, "projects_task_time_required")
  const update = (patch: Partial<ProjectsTaskRecord>): ProjectsTaskRecord => ({ ...task, ...patch,
    revision: task.revision + 1, updatedAt: input.now })
  const clearDecision = (value: ProjectsTaskRecord) => { delete value.pendingHumanDecision; return value }
  const followup = (next: ProjectsTaskRecord, kind: "check_failed" | "human_reopen", note: string): ProjectsTaskTransition => ({
    task: clearDecision(next), followup: { kind, conversationId: task.owner.conversationId,
      instructions: `${note}\n\nDone when: ${assignment.verificationCriterion}` },
  })

  switch (action.kind) {
    case "start": {
      actorRequired(actor, "application")
      stateRequired(task, "queued", "working", "reopened", "error_retrying", "waiting_on_you")
      if (task.pendingHumanDecision) throw new CodevalancheProjectsError("projects_task_human_decision_required")
      return { task: task.state === "working" ? task : update({ state: "working" }) }
    }
    case "native_completed": {
      actorRequired(actor, "application")
      if (action.assignmentRevision !== assignment.revision) throw new CodevalancheProjectsError("projects_task_assignment_stale")
      stateRequired(task, "working", "reopened", "error_retrying", "waiting_on_you", "checking")
      if (task.pendingHumanDecision) throw new CodevalancheProjectsError("projects_task_human_decision_required")
      return { task: task.state === "checking" ? task : update({ state: "checking" }) }
    }
    case "check": {
      actorRequired(actor, "coordinator")
      if (action.assignmentRevision !== assignment.revision) throw new CodevalancheProjectsError("projects_task_assignment_stale")
      if (action.criterion !== assignment.verificationCriterion) throw new CodevalancheProjectsError("projects_task_criterion_stale")
      text(action.checkId, "projects_task_check_identity_required")
      text(action.summary, "projects_task_check_summary_required")
      if (!Array.isArray(action.outcomeRefs) || !action.outcomeRefs.length || action.outcomeRefs.length > 64
        || action.outcomeRefs.some(ref => typeof ref !== "string" || !ref.trim())) throw new CodevalancheProjectsError("projects_task_check_evidence_required")
      if (!["passed", "failed", "unavailable"].includes(action.verdict)) throw new CodevalancheProjectsError("projects_task_check_verdict_invalid")
      const check: ProjectsTaskCheck = { id: action.checkId, assignmentRevision: action.assignmentRevision,
        criterion: action.criterion, verdict: action.verdict, summary: action.summary, outcomeRefs: [...action.outcomeRefs] }
      const old = task.checks.find(value => value.id === check.id)
      if (old) {
        if (!sameCheck(old, check)) throw new CodevalancheProjectsError("projects_task_check_conflict")
        return { task }
      }
      stateRequired(task, "checking", "rechecking")
      const base = { criterion: assignment.verificationCriterion, summary: action.summary,
        checks: [...task.checks, check].slice(-8), changedFiles: action.changedFiles ? files(action.changedFiles) : task.changedFiles }
      if (action.verdict === "passed") return { task: clearDecision(update({ ...base, state: "verified" })) }
      if (action.verdict === "unavailable") return { task: clearDecision(update({ ...base, state: "done_not_verified" })) }
      if (task.automaticReopenCount >= 2) return { task: update({ ...base, state: "waiting_on_you",
        pendingHumanDecision: { decisionId: action.checkId, assignmentRevision: assignment.revision,
          reason: action.summary, options: ["try_other_model", "stop"] } }) }
      return followup(update({ ...base, state: "reopened", roundCount: task.roundCount + 1,
        automaticReopenCount: task.automaticReopenCount + 1,
        reopenNote: action.summary, reopenedBy: { kind: "coordinator", ...(actor.id ? { id: actor.id } : {}) } }), "check_failed", action.summary)
    }
    case "reopen": {
      actorRequired(actor, "human")
      text(action.note, "projects_task_note_required")
      stateRequired(task, "verified", "done_not_verified", "accepted_by_you", "stopped")
      const next = update({ state: "reopened", criterion: assignment.verificationCriterion, summary: action.note,
        roundCount: task.roundCount + 1, reopenNote: action.note, reopenedBy: { kind: "human", id: actor.id! } })
      delete next.acceptedBy
      delete next.stoppedBy
      return followup(next, "human_reopen", action.note)
    }
    case "accept_as_is": {
      actorRequired(actor, "human")
      if (["working", "queued", "reopened", "error_retrying", "waiting_on_you"].includes(task.state)) throw new CodevalancheProjectsError("projects_task_stop_required")
      stateRequired(task, "done_not_verified", "checking", "rechecking", "stopped")
      return { task: clearDecision(update({ state: "accepted_by_you", acceptedBy: { kind: "human", id: actor.id! } })) }
    }
    case "verify_again": {
      actorRequired(actor, "human")
      stateRequired(task, "done_not_verified")
      return { task: update({ state: "rechecking" }) }
    }
    case "stop": {
      actorRequired(actor, "human", "coordinator")
      if (actor.kind === "coordinator") text(action.reason, "projects_task_reason_required")
      return { task: clearDecision(update({ state: "stopped", ...(action.reason ? { summary: action.reason } : {}),
        stoppedBy: { kind: actor.kind as "human" | "coordinator", ...(actor.id ? { id: actor.id } : {}) } })) }
    }
    case "skip": {
      actorRequired(actor, "human")
      if (task.state !== "queued") throw new CodevalancheProjectsError("projects_task_skip_requires_queued")
      return { task: clearDecision(update({ state: "stopped", stoppedBy: { kind: "human", id: actor.id! } })) }
    }
    case "mark_unread":
    case "mark_read": {
      actorRequired(actor, "human")
      const unread = action.kind === "mark_unread"
      if (task.unreadByUser[actor.id!] === unread) return { task }
      const entries = Object.entries(task.unreadByUser).filter(([id]) => id !== actor.id)
      // Read markers are display metadata, not a change to the task a pending decision checked.
      return { task: { ...task, unreadByUser: Object.fromEntries([...entries, [actor.id!, unread] as const].slice(-32)) } }
    }
    case "artifacts_changed": {
      actorRequired(actor, "application", "coordinator")
      const changed = files(action.changedFiles)
      if (task.state !== "verified") return { task }
      // An unreadable version is unknown, not a change: a stat failure or disabled local access never undoes a verification.
      const known = (version: string | undefined) => version !== undefined && version !== "unavailable"
      const relevant = changed.filter(value => task.changedFiles.some(checked => checked.path === value.path
        && known(checked.version) && known(value.version) && checked.version !== value.version))
      if (!relevant.length) return { task }
      return { task: update({ state: "rechecking", summary: relevant.map(value => value.path).join(", ") + " changed since verification" }) }
    }
    case "error_retrying": {
      actorRequired(actor, "application")
      text(action.reason, "projects_task_reason_required")
      stateRequired(task, "queued", "working", "reopened", "error_retrying")
      return { task: update({ state: "error_retrying", summary: action.reason }) }
    }
    case "waiting_on_you": {
      actorRequired(actor, "worker", "coordinator")
      text(action.reason, "projects_task_reason_required")
      stateRequired(task, "queued", "working", "reopened", "checking", "rechecking", "error_retrying", "waiting_on_you")
      return { task: update({ state: "waiting_on_you", summary: action.reason }) }
    }
    default: throw new CodevalancheProjectsError("projects_task_action_invalid")
  }
}
