import type { ProjectsOverviewTask, ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import { codevalancheStudioTakenOver, type DecisionCard, type DecisionsRunningItem, type DecisionsView } from "./codevalancheStudioDecisionsModel.ts"
import { codevalancheStudioSkippedTests, isCodevalancheStudioCheckFailed } from "./codevalancheStudioEvidenceModel.ts"
import { codevalancheStudioQueueConcerned, codevalancheStudioQueueReason } from "./codevalancheStudioQueueReason.ts"

/**
 * F01, the project's team in one projection: the threads list, the Coordinator's header and their numbers are
 * all read from here, so they cannot disagree. Pure: the engine's overview, the running-work feed and the
 * decisions view go in; nothing is guessed from a title or from the time.
 *
 * Four different things stay apart in a row: what the work is doing (`state`), whether its run is still heard
 * from (`connection`), what it waits for (`after`), and what a check said (`verdict`).
 */
export const CODEVALANCHE_STUDIO_TEAM_SECTIONS = ["decide", "attention", "working", "waiting", "check", "finished"] as const
export type TeamSection = (typeof CODEVALANCHE_STUDIO_TEAM_SECTIONS)[number]

export type TeamRowSituation =
  | "asks"
  | "failed" | "stalled" | "blocked" | "stopped_with_coordinator"
  | "working" | "stopping" | "stop_unconfirmed" | "takeover_waits"
  | "queued" | "waits_check" | "waits_merge" | "waits_folder" | "limit" | "paused" | "merge_waiting"
  | "to_check" | "check_failed" | "rechecking"
  | "verified" | "merged" | "merged_unverified" | "accepted" | "finished" | "stopped" | "taken_over" | "takeover_failed"

type TeamVerdict = "passed" | "failed" | "unable" | "stale" | null

export type TeamRow = {
  key: string
  conversationId: string
  title: string
  /** Set when another row has the same title: what tells the two apart (the agent's model, else its last change). */
  sameTitle: boolean
  /** Set when that row also runs the same model: when this one started, else its place among them, oldest first. */
  apart: { startedAt: string } | { place: number } | null
  section: TeamSection
  state: TeamRowSituation
  verdict: TeamVerdict
  /** Tests its passed check left out, in the check's own words. */
  skippedTests?: ReturnType<typeof codevalancheStudioSkippedTests>
  /** The files the check covered, and those the owner accepted, each as it was then: the word stands for no other content. */
  checkedFiles?: readonly { path: string; sha256?: string | null }[]; acceptedFiles?: readonly { path: string; sha256?: string | null }[] | null
  /** "lost": its run was not heard from lately. It is not "stopped": nobody stopped it. */
  connection: "ok" | "lost"
  /** Why it failed, when the engine wrote it down (`codevalancheStudioFailureText`). */
  failure: ProjectsOverviewTask["nativeError"]
  /** The agents it waits for, by title. */
  after: string[]
  steps: { done: number; total: number; added: number } | null
  /** The last action the run itself reported, with its time; null when there is none (then `updatedAt` is shown). */
  action: { text: string; at: string } | null
  /** The first request that waits on the owner, and how many wait in this conversation. */
  decision: DecisionCard | null
  decisions: number
  modelId: string | null
  updatedAt: string | null
  /** The request this work belongs to; null for work from before requests were recorded. */
  requestId: string | null
  assignmentId: string | null
  /** The agent whose work it checks, by title: its own end is never work to check. */
  verifierOf: string | null
  /** The same agent, by its id. */
  verifies: string | null
  /** The attempt its state speaks of, once it ended: its thread opens there. */
  runId: string | null
}

export type Team = {
  rows: TeamRow[]
  counts: Record<TeamSection, number>
  /** The request the owner is on now, as the engine recorded it; null when unknown. */
  currentRequestId: string | null
  /** The owner put the whole project on pause. */
  pause: TeamPause | null
  /** What the owner's stop of the Coordinator's latest reply did to the agents. */
  coordinatorStop: { stopped: number; working: number } | null
}

type TeamTask = ProjectsOverviewTask & { requestId?: string | null }
type TeamRun = DecisionsRunningItem & { currentStepTitle?: string | null; currentStepAt?: string | null; lastTs?: string | null }

/** The project's pause as the engine tells it (`pause_view`): what still runs and why, and what starts again on Resume. */
type ProjectPauseView = { atMs: number; coordinatorStopping?: boolean
  running?: readonly { agentId: string; why: ProjectPauseRunning }[]; resumes?: readonly string[] }
export type ProjectPauseRunning = "stopping" | "stop_unconfirmed" | "waits_for_you" | "started_by_you"
export type TeamPause = { atMs: number; coordinatorStopping: boolean; running: { agentId: string; title: string; why: ProjectPauseRunning }[]; resumes: { agentId: string; title: string }[] }

function verdictOf(task: ProjectsOverviewTask): TeamVerdict {
  const check = task.check
  if (!check) return null
  if (check.verification === "stale") return "stale"
  return check.outcome
}

/** Merged and checked are two things: work that reached the project unchecked says so. */
const reachedProject = (task: ProjectsOverviewTask): boolean => task.merge?.state === "merged" || task.merge?.state === "delivered"
const mergedState = (task: ProjectsOverviewTask): TeamRowSituation => task.state === "verified" ? "merged" : "merged_unverified"

function classify(task: ProjectsOverviewTask): { section: TeamSection; state: TeamRowSituation } {
  const group = task.ownerStatus?.group
  if (task.stopping) return task.stopUnconfirmed ? { section: "attention", state: "stop_unconfirmed" } : { section: "working", state: task.takeover?.state === "stopping" ? "takeover_waits" : "stopping" }
  if (codevalancheStudioTakenOver(task)) return { section: "finished", state: "taken_over" }
  if (task.state === "stopped" && task.takeover?.state === "failed") return { section: "attention", state: "takeover_failed" }
  if (group === "needs_owner") return { section: "decide", state: "asks" }
  if (task.waitingForLimit) return { section: "waiting", state: "limit" }
  if (task.pausedWithProject) return { section: "waiting", state: "paused" }
  if (task.state === "queued") {
    const reason = codevalancheStudioQueueReason(task)
    if (reason === "dependency_failed") return { section: "attention", state: "blocked" }
    return { section: "waiting", state: reason === "waiting_dependency" ? "waits_check" : reason === "waiting_delivery" ? "waits_merge"
      : task.queueReason === "shared_folder_writer" ? "waits_folder" : "queued" }
  }
  if (task.stalled) return { section: "attention", state: "stalled" }
  if (group === "closed") return { section: "finished", state: task.closedBy === "owner" ? "accepted" : reachedProject(task) ? mergedState(task)
    : task.state === "verified" ? "verified" : task.nativeError ? "failed" : task.state === "stopped" ? "stopped" : "finished" }
  if (task.nativeError) return { section: "attention", state: "failed" }
  if (task.stoppedWithCoordinator) return { section: "attention", state: "stopped_with_coordinator" }
  if (task.state === "stopped") return { section: "finished", state: "stopped" }
  if (task.check?.rerunning) return { section: "check", state: "rechecking" }
  if (group === "to_check") return task.verifierOf ? { section: "finished", state: "finished" } : { section: "check", state: isCodevalancheStudioCheckFailed(task.check) ? "check_failed" : "to_check" }
  if (group === "can_close") return { section: "finished", state: reachedProject(task) ? mergedState(task) : task.state === "verified" ? "verified" : "finished" }
  if (group === "working" && task.state === "verified") return { section: "waiting", state: "merge_waiting" }
  return { section: "working", state: "working" }
}

/** Whether the panel shows it waiting for its check. */
export const isCodevalancheStudioTaskToCheck = (task: ProjectsOverviewTask): boolean => classify(task).section === "check"

function stepsOf(task: ProjectsOverviewTask): TeamRow["steps"] {
  const steps = task.steps ?? []
  return steps.length ? { done: steps.filter(step => step.done).length, total: steps.length, added: steps.filter(step => step.new).length } : null
}

export function buildCodevalancheStudioTeam(input: {
  workspaceId: string
  overview: Pick<ProjectsOverviewView, "tasks" | "coordinatorConversationId"> & { currentRequestId?: string | null; pause?: ProjectPauseView | null; coordinatorStop?: Team["coordinatorStop"] }
  view: Pick<DecisionsView, "waiting" | "waitingConversationIds" | "waitingCounts">
  running: readonly TeamRun[]
  titles?: ReadonlyMap<string, string>
  coordinatorTitle: string
  /** Actions nobody knows the outcome of and updates the Coordinator may not have got: the owner settles each, on the Coordinator (counted as the header counts them). */
  unknownActions?: number
}): Team {
  const { overview, view } = input
  const runs = new Map<string, TeamRun>()
  for (const item of input.running) {
    if (item.workspaceId !== input.workspaceId || !item.conversationId) continue
    const kept = runs.get(item.conversationId)
    if (!kept || (item.lastTs ?? "") > (kept.lastTs ?? "")) runs.set(item.conversationId, item)
  }
  const requests = new Map<string, DecisionCard[]>()
  const add = (conversationId: string, card: DecisionCard) => requests.set(conversationId, [...requests.get(conversationId) ?? [], card])
  for (const card of view.waiting) {
    if (card.kind === "group") for (const member of card.members) add(member.conversationId, member)
    else add(card.conversationId, card)
  }
  const waits = new Set(view.waitingConversationIds)
  const decisionOf = (conversationId: string) => {
    const decision = requests.get(conversationId)?.[0] ?? null
    return { decision, decisions: view.waitingCounts?.get(conversationId) ?? (decision && decision.kind !== "group" ? decision.of : waits.has(conversationId) ? 1 : 0) }
  }
  const rows: TeamRow[] = []
  const seen = new Set<string>()
  const actionOf = (run: TeamRun | undefined): TeamRow["action"] => {
    const text = run?.currentStepTitle?.trim()
    // Since when it is on that step; a run with no plan says only when it was last heard.
    const at = run?.currentStepAt || run?.lastTs
    return run?.liveness === "live" && text && at ? { text, at } : null
  }
  for (const task of (overview.tasks ?? []) as readonly TeamTask[]) {
    if (task.ownerStatus?.group === "deleted") continue
    seen.add(task.conversationId)
    const run = runs.get(task.conversationId)
    const asks = waits.has(task.conversationId)
    const { section, state } = asks ? { section: "decide" as const, state: "asks" as const } : classify(task)
    rows.push({
      key: `task:${task.assignmentId}`, conversationId: task.conversationId, title: input.titles?.get(task.conversationId) || task.title, sameTitle: false, apart: null,
      section, state, verdict: verdictOf(task), skippedTests: codevalancheStudioSkippedTests(task.check), checkedFiles: task.check?.evidence?.files, acceptedFiles: task.acceptedFiles,
      connection: section === "working" && run?.liveness === "stale" ? "lost" : "ok",
      failure: state === "failed" ? task.nativeError ?? null : null,
      after: (task.queueReason === "shared_folder_writer" ? task.heldBy ?? [] : codevalancheStudioQueueConcerned(task.queueReason ?? "", task.after ?? [])).map(item => item.title).filter(Boolean),
      steps: stepsOf(task), action: section === "working" ? actionOf(run) : null,
      ...decisionOf(task.conversationId), modelId: task.modelId ?? null, updatedAt: task.updatedAt ?? null,
      requestId: task.requestId ?? null, assignmentId: task.assignmentId, verifierOf: task.verifierOf?.title?.trim() || null,
      verifies: task.verifierOf?.threadId ?? null, runId: section === "decide" || section === "working" ? null : task.lastRunId ?? null,
    })
  }
  // A request of the Coordinator itself, or of a conversation of the project that no agent task stands for.
  for (const conversationId of waits) {
    if (seen.has(conversationId)) continue
    seen.add(conversationId)
    rows.push({ ...plainRow(conversationId, conversationId === overview.coordinatorConversationId ? input.coordinatorTitle : input.titles?.get(conversationId) ?? ""),
      section: "decide", state: "asks", ...decisionOf(conversationId) })
  }
  for (const [conversationId, run] of runs) {
    if (seen.has(conversationId) || conversationId === overview.coordinatorConversationId || run.liveness !== "live") continue
    rows.push({ ...plainRow(conversationId, input.titles?.get(conversationId) ?? ""), section: "working", state: "working",
      action: actionOf(run), updatedAt: run.lastTs ?? run.startedAt ?? null })
  }
  for (let index = 0; index < (input.unknownActions ?? 0); index++) {
    rows.push({ ...plainRow(overview.coordinatorConversationId, input.coordinatorTitle), key: `unknown-action:${index}`, section: "decide", state: "asks", decisions: 1 })
  }
  const titles = new Map<string, number>()
  for (const row of rows) titles.set(row.title, (titles.get(row.title) ?? 0) + 1)
  for (const row of rows) row.sameTitle = titles.get(row.title)! > 1
  tellCodevalancheStudioTwinsApart(rows, overview.tasks ?? [])
  const named = (id: string) => rows.find(row => row.assignmentId === id)?.title ?? ""
  const pause = overview.pause ? {
    atMs: overview.pause.atMs, coordinatorStopping: overview.pause.coordinatorStopping === true,
    running: (overview.pause.running ?? []).map(({ agentId, why }) => ({ agentId, why, title: named(agentId) })),
    resumes: (overview.pause.resumes ?? []).map(agentId => ({ agentId, title: named(agentId) })),
  } : null
  return { rows, counts: countRows(rows), currentRequestId: overview.currentRequestId ?? null, pause, coordinatorStop: overview.coordinatorStop ?? null }
}

/** Same title, same model: the start tells them apart when each has its own minute; otherwise the order they were made in. */
function tellCodevalancheStudioTwinsApart(rows: readonly TeamRow[], tasks: readonly TeamTask[]): void {
  const startOf = new Map(tasks.map(task => [task.assignmentId, task.started?.atMs ?? null]))
  const groups = new Map<string, TeamRow[]>()
  for (const row of rows) {
    if (!row.sameTitle || !row.assignmentId) continue
    const key = JSON.stringify([row.title, row.modelId])
    groups.set(key, [...groups.get(key) ?? [], row])
  }
  for (const twins of groups.values()) {
    if (twins.length < 2) continue
    const starts = twins.map(row => startOf.get(row.assignmentId!) ?? null)
    const known = starts.every(at => at !== null) && new Set(starts.map(at => Math.floor(at! / 60_000))).size === twins.length
    twins.forEach((row, index) => { row.apart = known ? { startedAt: new Date(starts[index]!).toISOString() } : { place: index + 1 } })
  }
}

function plainRow(conversationId: string, title: string): TeamRow {
  return { key: `conversation:${conversationId}`, conversationId, title, sameTitle: false, apart: null, section: "working", state: "working", verdict: null, connection: "ok", failure: null,
    after: [], steps: null, action: null, decision: null, decisions: 0, modelId: null, updatedAt: null, requestId: null, assignmentId: null, verifierOf: null, verifies: null, runId: null }
}

function countRows(rows: readonly TeamRow[]): Team["counts"] {
  const counts = { decide: 0, attention: 0, working: 0, waiting: 0, check: 0, finished: 0 }
  for (const id of CODEVALANCHE_STUDIO_TEAM_SECTIONS) counts[id] = countCodevalancheStudioTeamSection(id, rows.filter(row => row.section === id))
  return counts
}

/** What waits on the owner is counted in requests, like every other number of decisions; the rest in threads. */
export const countCodevalancheStudioTeamSection = (id: TeamSection, rows: readonly TeamRow[]): number =>
  id === "decide" ? rows.reduce((sum, row) => sum + Math.max(1, row.decisions), 0) : rows.length

export type TeamStateFilter = "all" | TeamSection | "stopped"
/** `agent`: one agent, by its id, with the agents that check its work; `model`: the AI doing the work, by its id; the work itself is found with `query`. */
export type TeamFilter = { scope: "project" | "request"; state: TeamStateFilter; agent: string | null; model: string | null; query: string }
export const CODEVALANCHE_STUDIO_TEAM_NO_FILTER: TeamFilter = Object.freeze({ scope: "project", state: "all", agent: null, model: null, query: "" })

const STOPPED = new Set<TeamRowSituation>(["failed", "stopped", "stopped_with_coordinator"])
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase()

/**
 * The sections the list draws, in their fixed order and never empty, plus what the filter left out: "nothing here"
 * is said about the filter, never about the project. The current request's rows are the ones the engine recorded
 * for it; older work with no recorded request is counted apart (`unknownRequest`), not attributed to anybody.
 */
export function filterCodevalancheStudioTeam(team: Team, filter: TeamFilter): {
  sections: { id: TeamSection; rows: TeamRow[] }[]; shown: number; total: number; decisionsElsewhere: number; unknownRequest: number
} {
  const byRequest = filter.scope === "request" && team.currentRequestId !== null
  const inScope = byRequest ? team.rows.filter(row => row.requestId === team.currentRequestId) : team.rows
  const words = fold(filter.query).split(/\s+/).filter(Boolean)
  const rows = inScope.filter(row => (filter.state === "all" || (filter.state === "stopped" ? STOPPED.has(row.state) : row.section === filter.state))
    && (filter.agent === null || row.assignmentId === filter.agent || row.verifies === filter.agent) && (filter.model === null || row.modelId === filter.model) && words.every(word => fold(row.title).includes(word)))
  return {
    sections: CODEVALANCHE_STUDIO_TEAM_SECTIONS.map(id => ({ id, rows: rows.filter(row => row.section === id) })).filter(section => section.rows.length > 0),
    shown: rows.length, total: inScope.length,
    decisionsElsewhere: byRequest ? team.counts.decide - countCodevalancheStudioTeamSection("decide", inScope.filter(row => row.section === "decide")) : 0,
    unknownRequest: byRequest ? team.rows.filter(row => row.requestId === null && row.assignmentId !== null).length : 0,
  }
}

/**
 * The order on screen while the owner reads: a row stays in the place it had (even in the section it had) until the
 * pointer and the focus leave the list; its words still change. New rows go to the end of their own section.
 */
export function holdCodevalancheStudioTeamOrder(shown: readonly { id: TeamSection; keys: readonly string[] }[],
  sections: readonly { id: TeamSection; rows: TeamRow[] }[]): { id: TeamSection; rows: TeamRow[] }[] {
  const rows = new Map(sections.flatMap(section => section.rows.map(row => [row.key, row] as const)))
  const placed = new Set<string>()
  const held = new Map<TeamSection, TeamRow[]>()
  for (const { id, keys } of shown) {
    held.set(id, keys.flatMap(key => { const row = rows.get(key); if (!row) return []; placed.add(key); return [row] }))
  }
  for (const section of sections) held.set(section.id, [...held.get(section.id) ?? [], ...section.rows.filter(row => !placed.has(row.key))])
  return CODEVALANCHE_STUDIO_TEAM_SECTIONS.flatMap(id => held.get(id)?.length ? [{ id, rows: held.get(id)! }] : [])
}
