import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { isCodevalancheStudioTaskToCheck } from "./codevalancheStudioTeamModel.ts"

/**
 * §5b.7 "What changed while I was away" (mandat „ordinea mesajelor”, 5 Dec 2026): on return to the same mission,
 * ONE line when something relevant changed, e.g. "UI waits for your approval · PDF verified". Each part opens the
 * decision or the proof. Priority: an open decision, a blocker, then a verified result; a request resolved meanwhile
 * shows its outcome. The engine computes the changes from its persisted state since the owner last read them (F05,
 * 22 Dec 2026: one boundary per project, moved only by reading); this pure function only orders, de-duplicates and
 * phrases them, never a model call.
 *
 * The types mirror B's contract (`ProjectsVisit`, `ProjectsOwnerDecision`, `ProjectsMissionResult`) structurally,
 * so this file needs no change when the contract's types land in `lib/projects/codevalancheProjectsView.ts`.
 */
type DecisionAuthor = { kind: "worker"; agentId: string; title: string } | { kind: "coordinator" }
type DecisionOutcome = null | { action: string; option?: number; text?: string | null; windowId?: string | null; atMs: number | null }
type AwayVisitChange = {
  identity: string
  kind: "decision" | "blocked" | "verified" | "working" | "reported" | "stopped" | "resolved"
  /** What the owner saw of it: sent back when it was read, so anything newer stays news. */
  state?: Record<string, unknown>
  /** It failed since the last reading and its latest attempt is verified; the failed attempt is `failedRunId`. */
  recovered?: boolean; failedRunId?: string | null
  decisionId?: string; author?: DecisionAuthor; summary?: string; outcome?: DecisionOutcome
  /** A decision that is not an agent's own request: a check to run, a result nobody could check, a merge, an action with an unknown outcome, a scheduled task. */
  asks?: "check" | "result" | "merge" | "action" | "routine"; conversationId?: string | null
  agentId?: string; title?: string; attempt?: number; status?: string; checkId?: number; versionChanged?: boolean; previousVersion?: boolean
  /** Finished, and nobody will check it. */
  unchecked?: boolean
  /** What became of it after the app closed while it worked. */
  interrupted?: "started_again" | "not_started_again" | "step_unconfirmed"
  /** The content fingerprint of the verified files (engine ≥ execuție 36): the proof the part opens is exactly this one. */
  fingerprint?: string | null
  /** The owner's request it belongs to; missing when that was never recorded (F05-16). */
  request?: { id: string; current: boolean; atMs: number | null } | null
}
export type AwayVisit = { since: { atMs: number } | null; changes: AwayVisitChange[] }
type AwayDecision = { decisionId: string; kind: "worker_approval" | "worker_question" | "coordinator_question"; author: DecisionAuthor; destination: { conversationId: string; runId: string | null; agentId: string | null }; requestRef: string }
type AwayWorker = { agentId: string; title: string; conversationId: string }

export type AwayTarget =
  | { kind: "decision"; decisionId: string; decisionKind: AwayDecision["kind"] | AwayAsks | null; agentId?: string | null; conversationId: string | null; requestRef: string | null
      /** It was settled meanwhile: no card of it waits in any list. */
      closed?: boolean }
  | { kind: "proof"; agentId: string; checkId: number | null; fingerprint: string | null; failedRunId?: string | null; conversationId: string | null }
  | { kind: "agent"; agentId: string; conversationId: string | null }
type AwayAsks = NonNullable<AwayVisitChange["asks"]>

export type AwayPart = {
  identity: string
  state: Record<string, unknown> | null
  /** The localized sentence and its values; the caller translates. */
  text: "waitsApproval" | "waitsAnswer" | "coordinatorAsks" | "blocked" | "failed" | "verified" | "recovered" | "previousVerified" | "working" | "reported" | "finished" | "stopUnconfirmed" | "startedAgain" | "notStartedAgain" | "stepUnconfirmed" | "approved" | "denied" | "answered" | "stopped" | "replaced" | "expired" | "withdrawn" | "agentStopped"
  who: string
  target: AwayTarget
  /** The request it belongs to: a change of another one than the one at work says so. */
  request?: AwayVisitChange["request"]
}

const PRIORITY = { decision: 0, blocked: 1, verified: 2, working: 3, reported: 4, stopped: 5, resolved: 6 } as const

/** At most this many parts on the line; "+2 more" opens exactly the others. */
const AWAY_LINE_MAX_PARTS = 3

export type AwayLine = { parts: AwayPart[]; rest: AwayPart[] }

/** The one "while you were away" surface (the transcript's old digest is retired, 5 Dec 2026). */
export function buildCodevalancheStudioCoordinatorAwayLine(input: {
  visit: AwayVisit | null | undefined
  decisions?: readonly AwayDecision[] | null
  workers?: readonly AwayWorker[] | null
}): AwayLine {
  const parts = awayParts(input)
  return { parts: parts.slice(0, AWAY_LINE_MAX_PARTS), rest: parts.slice(AWAY_LINE_MAX_PARTS) }
}

/** The changes the owner read, each in the state that was on the screen (`visit_read`). */
export function readCodevalancheStudioAwayParts(parts: readonly AwayPart[]): Record<string, Record<string, unknown>> {
  return Object.fromEntries(parts.flatMap(part => part.state ? [[part.identity, part.state]] : []))
}

/**
 * Is there something newer than the summary on the screen? Compared by what the summary speaks of (each decision's
 * state, each agent's attempt and status), never by time: progress inside a turn is no update.
 */
type AwayRevisionView = { ownerDecisions?: { items?: readonly { decisionId: string; state?: string }[] | null } | null
  missionResult?: { workers?: readonly { agentId: string; attempt?: number; status?: string }[] | null } | null
  checkRequests?: readonly { id: string }[] | null; routineProposals?: readonly { requestId: string; state?: string }[] | null
  tasks?: readonly { assignmentId: string; state?: string; stopUnconfirmed?: boolean; ownerStatus?: { ownerNeed?: string | null } | null }[] | null }
export function codevalancheStudioAwayRevision(view: AwayRevisionView | null | undefined): string {
  return JSON.stringify([(view?.ownerDecisions?.items ?? []).map(item => [item.decisionId, item.state]).sort(),
    (view?.missionResult?.workers ?? []).map(worker => [worker.agentId, worker.attempt, worker.status]).sort(),
    (view?.checkRequests ?? []).map(request => request.id).sort(),
    (view?.routineProposals ?? []).filter(proposal => proposal.state === "open").map(proposal => proposal.requestId).sort(),
    (view?.tasks ?? []).flatMap(task => task.ownerStatus?.ownerNeed ? [[task.assignmentId, task.ownerStatus.ownerNeed]] : []).sort(),
    // The verdict and an unanswered stop, which the agents' results above do not carry.
    (view?.tasks ?? []).flatMap(task => task.state === "verified" || task.stopUnconfirmed ? [[task.assignmentId, task.state === "verified" ? "verified" : "stop"]] : []).sort()])
}

/** What is worth reading an empty summary again for: anything but work that only goes on. */
export function codevalancheStudioAwayNewsRevision(view: AwayRevisionView | null | undefined): string {
  return codevalancheStudioAwayRevision(view && { ...view, missionResult: { workers: (view.missionResult?.workers ?? []).filter(worker => worker.status !== "working") } })
}

/** "Finished, to check" is on the screen for an agent that no longer waits for its check: the line is wrong, not only older. */
export function isCodevalancheStudioAwayLineWrong(line: AwayLine, tasks: readonly ProjectsOverviewTask[] | null | undefined): boolean {
  const toCheck = new Map((tasks ?? []).map(task => [task.assignmentId, isCodevalancheStudioTaskToCheck(task)]))
  return [...line.parts, ...line.rest].some(part => part.text === "reported" && part.target.kind === "agent" && toCheck.get(part.target.agentId) === false)
}

const INTERRUPTED_TEXT = { started_again: "startedAgain", not_started_again: "notStartedAgain", step_unconfirmed: "stepUnconfirmed" } as const
const ASKS_TEXT = { check: "waitsApproval", result: "waitsAnswer", routine: "waitsApproval", merge: "waitsAnswer", action: "waitsAnswer" } as const

function awayParts(input: Parameters<typeof buildCodevalancheStudioCoordinatorAwayLine>[0]): AwayPart[] {
  const visit = input.visit
  if (!visit?.changes.length) return []
  const decisionOf = new Map((input.decisions ?? []).map(decision => [decision.decisionId, decision]))
  const workerOf = new Map((input.workers ?? []).map(worker => [worker.agentId, worker]))
  // One outcome per identity: the most urgent form of it wins (a replay of the same events adds nothing).
  const byIdentity = new Map<string, AwayVisitChange>()
  for (const change of visit.changes) {
    // On a first visit (no mark yet) only the current, provable state: nothing "resolved meanwhile".
    if (change.kind === "resolved" && !visit.since) continue
    const kept = byIdentity.get(change.identity)
    if (!kept || PRIORITY[change.kind] < PRIORITY[kept.kind]) byIdentity.set(change.identity, change)
  }
  const ordered = [...byIdentity.values()].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind])
  const parts: AwayPart[] = []
  const add = (change: AwayVisitChange, part: Omit<AwayPart, "identity" | "state" | "request">) =>
    parts.push({ identity: change.identity, state: change.state ?? null, ...part, ...change.request ? { request: change.request } : {} })
  for (const change of ordered) {
    const worker = change.agentId ? workerOf.get(change.agentId) : undefined
    if (change.kind === "decision" || change.kind === "resolved") {
      if (!change.decisionId) continue
      const decision = decisionOf.get(change.decisionId)
      const author = change.author ?? decision?.author
      const who = author?.kind === "worker" ? author.title : ""
      const target: AwayTarget = { kind: "decision", decisionId: change.decisionId, decisionKind: change.asks ?? decision?.kind ?? null, agentId: change.agentId ?? null,
        conversationId: decision?.destination.conversationId ?? change.conversationId ?? worker?.conversationId ?? null, requestRef: decision?.requestRef ?? null, ...change.kind === "resolved" ? { closed: true } : {} }
      if (change.kind === "decision") {
        const asks = change.asks ? ASKS_TEXT[change.asks] : author?.kind === "coordinator" || decision?.kind === "coordinator_question" ? "coordinatorAsks"
          : decision?.kind === "worker_question" ? "waitsAnswer" : "waitsApproval"
        add(change, { text: asks, who, target })
      } else {
        const action = change.outcome?.action
        // "No longer needed" is the owner's own close: nobody answered, and no agent took it back.
        const text = action === "dismissed" ? "stopped" : action === "approved" || action === "denied" || action === "stopped" || action === "replaced" || action === "expired" || action === "withdrawn" ? action : "answered"
        add(change, { text, who, target })
      }
      continue
    }
    if (!change.agentId) continue
    const who = change.title ?? worker?.title ?? ""
    if (change.kind === "reported" || change.kind === "stopped" || change.kind === "working") {
      add(change, { who,
        text: change.interrupted ? INTERRUPTED_TEXT[change.interrupted] : change.kind === "stopped" ? "agentStopped" : change.kind === "reported" && change.unchecked ? "finished" : change.kind,
        target: { kind: "agent", agentId: change.agentId, conversationId: worker?.conversationId ?? null } })
    } else if (change.kind === "blocked") {
      add(change, { who,
        text: change.interrupted ? INTERRUPTED_TEXT[change.interrupted] : change.status === "failed" ? "failed" : change.status === "stop_unconfirmed" ? "stopUnconfirmed" : "blocked", target: { kind: "agent", agentId: change.agentId, conversationId: worker?.conversationId ?? null } })
    } else {
      // "PDF verified" needs proof of the version shown; a changed file reads "the previous version was verified".
      add(change, { text: change.versionChanged || change.previousVersion ? "previousVerified" : change.recovered ? "recovered" : "verified", who,
        target: { kind: "proof", agentId: change.agentId, checkId: change.checkId ?? null, fingerprint: change.fingerprint ?? null, failedRunId: change.recovered ? change.failedRunId ?? null : null, conversationId: worker?.conversationId ?? null } })
    }
  }
  return parts
}
