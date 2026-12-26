import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { SidebarCardSignal } from "./codevalancheStudioSidebarCardModel.ts"

/**
 * The left bar inside a project (owner, approved 10 Nov 2026, SPEC-BARA-STANGA,
 * mockup B1/B8/B11): one list of the person's conversations and the
 * coordinator's agents, in the Overview's groups. The top tabs are gone: what
 * the person closed waits behind one "Closed N" row at the end.
 *
 * Pure on purpose: which group a card is in and how many cards a group shows
 * are rules, unit-tested without React.
 */
export type ProjectSidebarGroupId = "waiting" | "working" | "queued" | "done"
export const PROJECT_SIDEBAR_GROUPS: readonly ProjectSidebarGroupId[] = ["waiting", "working", "queued", "done"]

/** A group shows this many cards first, then "Show 10 more" steps. */
export const PROJECT_SIDEBAR_FIRST = 5
const PROJECT_SIDEBAR_STEP = 10

/** What the coordinator's overview knows about an agent's conversation (absent for the person's own). */
export type ProjectSidebarAgentFacts = Pick<ProjectsOverviewTask, "state" | "nativeWorking">
  & Partial<Pick<ProjectsOverviewTask, "closedBy" | "activeAssignment">>

/** Only an explicit close ends the card; a completed answer alone stays open. */
export function isProjectSidebarAgentClosed(agent: ProjectSidebarAgentFacts | null | undefined): boolean {
  return !!agent?.closedBy && agent.activeAssignment !== true
}

/**
 * The conversation's own live state wins (it asks, it needs permission, it is
 * running); then the agent's task as the Overview groups it; everything else
 * the person has not closed is Done, an idle conversation of theirs included.
 * A conversation of theirs whose last run failed waits on them (check of
 * 1.1.56: it sat under Done with the idle icon).
 */
export function projectSidebarGroupOf(input: { signal: SidebarCardSignal | null; agent?: ProjectSidebarAgentFacts | null; ownRunFailed?: boolean }): ProjectSidebarGroupId {
  const kind = input.signal?.kind
  if (kind === "asks" || kind === "permission" || kind === "waiting") return "waiting"
  if (kind === "working" || kind === "progress") return "working"
  const agent = input.agent
  if (!agent) return input.ownRunFailed ? "waiting" : "done"
  if (agent.state === "waiting_on_you") return "waiting"
  if (agent.state === "working" || agent.state === "checking" || agent.state === "rechecking") return "working"
  if (agent.state === "queued" || agent.state === "reopened" || agent.state === "error_retrying") return agent.nativeWorking ? "working" : "queued"
  if (agent.state === "unknown" && agent.nativeWorking) return "working"
  return "done"
}

export type ProjectSidebarCard<T> = { item: T; closed: boolean; group: ProjectSidebarGroupId }

/** The open cards by group (empty groups left out, in the fixed order) and the closed ones apart. */
export function groupProjectSidebarCards<T>(cards: readonly ProjectSidebarCard<T>[]): { groups: { id: ProjectSidebarGroupId; items: T[] }[]; closed: T[] } {
  const groups = PROJECT_SIDEBAR_GROUPS.map(id => ({ id, items: cards.filter(card => !card.closed && card.group === id).map(card => card.item) }))
  return { groups: groups.filter(group => group.items.length > 0), closed: cards.filter(card => card.closed).map(card => card.item) }
}

/**
 * How many cards a group shows, given how far the person has opened it.
 * "Waiting on you" always shows everything. `more` is the next step's exact
 * size ("Show 3 more" on the last one); `less` returns to the first five.
 */
export function projectSidebarGroupWindow(group: ProjectSidebarGroupId, total: number, opened: number): { visible: number; more: number | null; less: boolean } {
  if (group === "waiting" || total <= PROJECT_SIDEBAR_FIRST) return { visible: total, more: null, less: false }
  const visible = Math.min(total, Math.max(PROJECT_SIDEBAR_FIRST, opened))
  return { visible, more: visible < total ? Math.min(PROJECT_SIDEBAR_STEP, total - visible) : null, less: visible === total }
}

/** The next window after "Show N more". */
export function nextProjectSidebarGroupWindow(opened: number, total: number): number {
  return Math.min(total, Math.max(PROJECT_SIDEBAR_FIRST, opened) + PROJECT_SIDEBAR_STEP)
}

/**
 * The status icon in front of a card's title (SPEC-BARA-STANGA "Card", B2):
 * half amber = waiting on you, spinner = working, ring of dots = queued, dot =
 * done but not verified, green check = verified, square = stopped, red alert =
 * error, grey dashed ring = the person's own conversation, idle.
 */
export type ProjectSidebarStatus = "waiting" | "working" | "queued" | "done" | "verified" | "stopped" | "error" | "idle"

export type ProjectSidebarAgentStatusFacts = ProjectSidebarAgentFacts & { failed?: boolean }

export function projectSidebarStatusOf(input: { signal: SidebarCardSignal | null; agent?: ProjectSidebarAgentStatusFacts | null; ownRunFailed?: boolean }): ProjectSidebarStatus {
  const kind = input.signal?.kind
  if (kind === "asks" || kind === "permission" || kind === "waiting") return "waiting"
  if (kind === "working" || kind === "progress") return "working"
  if (kind === "stopped") return "stopped"
  const agent = input.agent
  if (!agent) return input.ownRunFailed ? "error" : kind === "verified" ? "verified" : "idle"
  if (agent.state === "waiting_on_you") return "waiting"
  if (agent.state === "working" || agent.state === "checking" || agent.state === "rechecking") return "working"
  if (agent.state === "verified" || agent.state === "accepted_by_you") return "verified"
  if (agent.failed && !agent.nativeWorking) return "error"
  if (agent.state === "queued" || agent.state === "reopened" || agent.state === "error_retrying") return agent.nativeWorking ? "working" : "queued"
  if (agent.state === "done_not_verified") return "done"
  if (agent.state === "stopped") return "stopped"
  return agent.nativeWorking ? "working" : "done"
}

/** Only the amber and red states get a chip on the right; the rest show the time. */
export function projectSidebarStatusHasChip(status: ProjectSidebarStatus, signal: SidebarCardSignal | null): boolean {
  return status === "error" || (status === "waiting" && !!signal)
}

/**
 * A long branch or folder keeps its start and its last segment ("feature/…/login-form");
 * the full name is in the tooltip. Folders show only their last folder name.
 */
export function middleTruncateProjectSidebarPath(text: string, max = 30): string {
  if (text.length <= max) return text
  const parts = text.split("/")
  const last = parts[parts.length - 1] ?? ""
  if (parts.length > 1 && last.length + 2 < max) {
    const head = text.slice(0, Math.max(1, max - last.length - 2))
    return `${head}…/${last}`
  }
  const keep = Math.floor((max - 1) / 2)
  return `${text.slice(0, keep)}…${text.slice(text.length - (max - 1 - keep))}`
}

/**
 * An agent's own copy has a folder and a branch the app named with signs, not words ("…/worktrees/<12>/<12>" and
 * "projects/worker-<20>", after the owner's prefix, if any): the screen says what it is instead.
 */
export const isCodevalancheAppMadeBranch = (branch: string) => /(?:^|\/)projects\/worker-[0-9a-f]{20}$/u.test(branch)

export function isProjectSidebarOwnCopy(place: string): boolean {
  return isCodevalancheAppMadeBranch(place) || /[\\/]worktrees[\\/][0-9a-f]{12}[\\/][0-9a-f]{12}[\\/]*$/u.test(place)
}

export function projectSidebarFolderName(path: string): string {
  const parts = path.replace(/[\\/]+$/u, "").split(/[\\/]/u)
  return parts[parts.length - 1] || path
}
