import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import { projectSidebarGroupOf } from "./codevalancheStudioProjectSidebarGroupsModel.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type {
  CodevalancheGitBranchReadModel,
  CodevalancheGitWorktreeEntry,
} from "@/lib/codevalanche/workspace/git/gitStatusWorktrees.ts"
import { codevalancheExecutionPathKey, type CodevalancheComposerEnvironmentSelection } from "../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"

/**
 * WHICH CHECKOUT A RUN LANDS IN.
 *
 * The rules here are the ones coding agents (Claude Code among them) converged on,
 * written as predicates so the picker cannot drift from them:
 *
 *   - the control appears only when there is something to choose between;
 *   - the branch that already has a worktree is REUSED, never duplicated;
 *   - the main checkout is named for what it is, not "worktree #1".
 *
 * Kept apart from the component so each rule is testable without a browser.
 */

export type EnvironmentCheckouts = Pick<CodevalancheGitBranchReadModel, "worktrees"> & {
  branches: readonly { shortName: string }[]
}

export type CodevalancheEnvironmentOption = {
  readonly kind: "local" | "worktree"
  readonly path: string
  readonly branch: string | null
  readonly label: string
  readonly isCurrent: boolean
}

/** Compare folders the same way the execution context does, including case-sensitive paths. */
export function isSameCheckout(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a?.trim() && !!b?.trim() && codevalancheExecutionPathKey(a) === codevalancheExecutionPathKey(b)
}

/**
 * Git lists the main checkout first in `worktree list --porcelain`. Everything
 * after it is a linked worktree; there is no flag to read, so the position is
 * the fact.
 */
export function resolveMainCheckout(
  readModel: EnvironmentCheckouts,
): CodevalancheGitWorktreeEntry | null {
  return readModel.worktrees[0] ?? null
}

export function resolveLinkedWorktrees(
  readModel: EnvironmentCheckouts,
): readonly CodevalancheGitWorktreeEntry[] {
  return readModel.worktrees.slice(1)
}

/** `refs/heads/topic` → `topic`; a detached worktree has no branch at all. */
export function shortBranchName(refName: string | null | undefined): string | null {
  if (!refName) return null
  return refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName
}

/**
 * THE VISIBILITY RULE.
 *
 * A control offering one immovable option is a control that lies about being a
 * choice. So the chip appears only when the project is a Git repository — the
 * only place a second checkout can exist — and either there are already linked
 * worktrees to switch between, or a new one could be created.
 */
export function shouldShowEnvironmentPicker(input: {
  readonly hasProject: boolean
  readonly isGitRepository: boolean
  readonly linkedWorktreeCount: number
  readonly canCreateWorktree: boolean
}): boolean {
  if (!input.hasProject || !input.isGitRepository) return false
  return input.linkedWorktreeCount > 0 || input.canCreateWorktree
}

/**
 * "New worktree" ALWAYS MAKES A NEW BRANCH.
 *
 * The obvious design — a worktree on the branch you are already on — is one Git
 * will not perform: a branch may be checked out in exactly one place, and the
 * main checkout counts. Measured against a real repository, the current branch
 * always reports `checkedOutInWorktree` pointing at the main checkout, so a
 * rule of "offer it when this branch has no worktree" would hide the action
 * permanently. The usual resolution — the new worktree
 * gets a new branch — and so does this.
 *
 * A branch that DOES already have a linked worktree is therefore never a reason
 * to hide the action; it is offered as a row to switch to, one level up.
 */
export function canCreateWorktree(tree: CodevalancheGitWorktreeEntry | undefined): boolean {
  // Something must exist to branch FROM. A repository with no commit yet has no
  // HEAD branch, and `worktree add -b` would fail on it.
  return !!tree && !tree.bare && !tree.prunable && !!tree.headOid && !/^0+$/u.test(tree.headOid)
}

/**
 * The name the new branch gets: the current one with a suffix, and a counter
 * only when that is already taken. Derived rather than timestamped so the
 * branch reads like something a person made, and so the same repository state
 * always produces the same name.
 */
export function resolveNewWorktreeBranchName(input: {
  readonly base: string | null
  readonly readModel: EnvironmentCheckouts | null
}): string {
  const base = (input.base ?? "main").trim() || "main"
  const taken = new Set((input.readModel?.branches ?? []).map((branch) => branch.shortName))
  const first = `${base}-worktree`
  if (!taken.has(first)) return first
  for (let index = 2; index < 500; index += 1) {
    const candidate = `${base}-worktree-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-worktree-${taken.size + 1}`
}

export function buildCodevalancheEnvironmentOptions(input: {
  readonly readModel: EnvironmentCheckouts | null
  readonly currentCheckoutPath: string | null
  readonly projectRoot?: string | null
}): readonly CodevalancheEnvironmentOption[] {
  if (!input.readModel) return []
  // A project may itself be a linked checkout. Only its actual root means "local".
  const main = input.projectRoot
    ? input.readModel.worktrees.find(tree => isSameCheckout(tree.path, input.projectRoot))
    : resolveMainCheckout(input.readModel)
  const options: CodevalancheEnvironmentOption[] = []
  if (main && !main.bare && !main.prunable) {
    options.push({
      kind: "local",
      path: main.path,
      branch: shortBranchName(main.branch),
      label: studioT("studio.environment.localProject"),
      isCurrent: isSameCheckout(main.path, input.currentCheckoutPath),
    })
  }
  for (const worktree of input.readModel.worktrees) {
    if (worktree === main || worktree.bare || worktree.prunable) continue
    const branch = shortBranchName(worktree.branch)
    options.push({
      kind: "worktree",
      path: worktree.path,
      branch,
      label: branch ?? studioT("studio.environment.detachedWorktree"),
      isCurrent: isSameCheckout(worktree.path, input.currentCheckoutPath),
    })
  }
  return options
}

/** Only observed activity counts. An assignment's own worktree wins over the run's project root. */
export function checkoutWorkers(input: {
  workspaceId: string
  root: string
  tasks: readonly Pick<ProjectsOverviewTask, "conversationId" | "worktreePath" | "agentName" | "title" | "stale" | "state" | "nativeWorking" | "activeAssignment" | "closedBy">[]
  runs: readonly Pick<CodevalancheRunningWorkItem, "workspaceId" | "workspaceRoot" | "conversationId" | "liveness">[]
  titles: readonly { id: string; title: string }[]
}) {
  const people = new Map<string, { path: string; name: string }>()
  const tasks = new Map(input.tasks.filter(task => !task.stale).map(task => [task.conversationId, task]))
  for (const [id, task] of tasks) {
    if (!task.activeAssignment || task.closedBy || task.nativeWorking === false ||
      projectSidebarGroupOf({ signal: null, agent: task }) !== "working") continue
    const name = task.agentName?.trim() || task.title.trim()
    if (name) people.set(id, { path: task.worktreePath || input.root, name })
  }
  for (const run of input.runs) {
    const id = run.conversationId
    if (run.workspaceId !== input.workspaceId || !id || run.liveness !== "live") continue
    const task = tasks.get(id)
    const name = task?.agentName?.trim() || task?.title.trim() || input.titles.find(row => row.id === id)?.title.trim()
    const path = task?.worktreePath || run.workspaceRoot
    if (name && path) people.set(id, { path, name })
  }
  return (path: string) => [...people.values()].filter(person => isSameCheckout(path, person.path)).map(person => person.name)
}

/** The chip's own text: short, and it says which kind of checkout you are in. */
export function resolveEnvironmentShortLabel(input: {
  readonly options: readonly CodevalancheEnvironmentOption[]
  readonly isPending: boolean
  readonly selection?: CodevalancheComposerEnvironmentSelection | null
}): string {
  if (input.selection?.kind === "new-worktree") return studioT("studio.environment.newWorktree")
  if (input.isPending) return studioT("studio.environment.newWorktreePending")
  const current = input.options.find((option) => option.isCurrent)
  if (!current) return studioT("studio.environment.shortLocal")
  return current.kind === "local" ? studioT("studio.environment.shortLocal") : current.label
}
