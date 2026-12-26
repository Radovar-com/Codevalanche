import { excerptCodevalancheText } from "../../../lib/codevalanche/text/codevalancheTextBoundary.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  startVisibleCompletionScheduledBrowserPoll,
  type BrowserTimerRuntime,
  type BrowserVisibilitySource,
} from "../../../lib/ui/browserTimer.ts"

const FILES_SHOWN = 3

/** Why a branch was not opened, when files Git ignores here stand where that branch has its own. */
export function codevalancheStudioIgnoredFilesNotice(files: readonly string[] | undefined): string | null {
  if (!files?.length) return null
  const more = files.length - FILES_SHOWN
  return studioT("studio.git.ignoredFilesInTheWay", { files: files.slice(0, FILES_SHOWN).join(", ") + (more > 0 ? ` +${more}` : "") })
}

type CodevalancheStudioActivityGitBranch = {
  name: string
  kind: "local" | "remote"
  current: boolean
  upstream: string | null
  worktreePath: string | null
}

export type CodevalancheStudioActivityGitRepositoryState = {
  initialized: boolean
  repositoryRoot: string | null
  headSha: string | null
  currentBranch: string | null
  detached: boolean
  defaultBranch: string | null
  upstream: string | null
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
  dirty: boolean
  remotes: string[]
  branches: CodevalancheStudioActivityGitBranch[]
  canInitialize?: boolean
  containingRepositoryRoot?: string | null
  gitMissing?: true
  worktreePath?: string | null
  metadataAvailability?: { branches: boolean; worktrees: boolean }
}

export type CodevalancheStudioActivityGitActionName =
  | "init"
  | "commit"
  | "push"
  | "pull"
  | "commit_and_push"
  | "fetch"
  | "create_branch"
  | "checkout_branch"

export type CodevalancheStudioActivityGitClientState = {
  phase: "idle" | "loading" | "ready" | "running" | "succeeded" | "failed"
  repository: CodevalancheStudioActivityGitRepositoryState | null
  selectedBranch: string | null
  activeAction: CodevalancheStudioActivityGitActionName | null
  pendingConfirmation: CodevalancheStudioActivityGitActionName | null
  resultMessage: string | null
  errorMessage: string | null
  /** Git's own words under a failure, so the panel can quote them beneath the plain sentence. */
  errorDetail: string | null
  /**
   * The last read of the repository failed (Git too slow, or not answering).
   * Kept apart from `errorMessage`, which belongs to an action the user started:
   * a read that failed is a calm "not available right now", never a red alert,
   * and the last good repository state stays on screen.
   */
  readFailed: boolean
}

export type CodevalancheStudioActivityGitClientEvent =
  | { type: "loading" }
  | { type: "loaded"; state: CodevalancheStudioActivityGitRepositoryState }
  | { type: "load_failed"; message: string }
  | { type: "branch_selected"; branch: string }
  | { type: "confirmation_requested"; action: CodevalancheStudioActivityGitActionName }
  | { type: "confirmation_cancelled" }
  | { type: "mutation_started"; action: CodevalancheStudioActivityGitActionName }
  | { type: "mutation_succeeded"; state: CodevalancheStudioActivityGitRepositoryState; message: string }
  | { type: "mutation_failed"; state?: CodevalancheStudioActivityGitRepositoryState; message: string; detail?: string | null }
  | { type: "result_dismissed" }

export type CodevalancheStudioActivityGitActionGate = {
  allowed: boolean
  code: string
  message: string | null
  confirmable: boolean
}

export type CodevalancheStudioActivityGitActionAffordance = {
  disabled: boolean
  code: string
  reason: string | null
}

export const CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT = "codevalanche:studio-activity-fix-pull-request"
/**
 * The watcher-only handover. The Activity event above pastes a prompt into the
 * composer draft and leaves sending to the user; this one asks the composer to
 * submit the prompt itself. The composer writes the outcome back on the detail
 * (dispatchEvent is synchronous) so the sender knows whether the fix was taken:
 * no outcome means no composer for that workspace was mounted.
 */
export const CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT = "codevalanche:studio-watcher-fix-pull-request"

type CodevalancheStudioWatcherFixPullRequestOutcome = "accepted" | "refused_draft_not_empty"

export type CodevalancheStudioWatcherFixPullRequestDetail = {
  workspaceId: string
  pullRequestNumber: number
  /**
   * R2-5: the pull request's own conversation. Only the composer of THIS
   * conversation may take the fix; no outcome means it is not on screen.
   */
  conversationId: string
  prompt: string
  /**
   * When true, submit the fix even if the composer holds an unsent draft,
   * restoring the user's draft immediately after submission.
   */
  preserveDraft?: boolean
  /** Taking the event only identifies the listener. The turn needs its own receipt. */
  submission?: Promise<"accepted" | "stopped" | "failed">
  outcome?: CodevalancheStudioWatcherFixPullRequestOutcome
}
const CODEVALANCHE_STUDIO_ACTIVITY_GIT_POLL_MS = 5_000

/** Speed 19: a hidden window asks Git nothing; it reads once when shown again. */
export function startCodevalancheStudioActivityGitPoll(
  task: () => void | Promise<void>,
  runtime: BrowserTimerRuntime = globalThis,
  visibility?: BrowserVisibilitySource | null,
) {
  return startVisibleCompletionScheduledBrowserPoll(task, CODEVALANCHE_STUDIO_ACTIVITY_GIT_POLL_MS, { runtime, visibility })
}

export function createCodevalancheStudioActivityGitClientState(): CodevalancheStudioActivityGitClientState {
  return {
    phase: "idle",
    repository: null,
    selectedBranch: null,
    activeAction: null,
    pendingConfirmation: null,
    resultMessage: null,
    errorMessage: null,
    errorDetail: null,
    readFailed: false,
  }
}

export function reduceCodevalancheStudioActivityGitClientState(
  state: CodevalancheStudioActivityGitClientState,
  event: CodevalancheStudioActivityGitClientEvent,
): CodevalancheStudioActivityGitClientState {
  if (event.type === "loading") return { ...state, phase: "loading", errorMessage: null }
  if (event.type === "loaded") {
    const selectedStillExists = state.selectedBranch
      && event.state.branches.some((branch) => branch.name === state.selectedBranch)
    return {
      ...state,
      phase: "ready",
      repository: event.state,
      selectedBranch: selectedStillExists ? state.selectedBranch : event.state.currentBranch,
      activeAction: null,
      errorMessage: null,
      readFailed: false,
    }
  }
  if (event.type === "load_failed") {
    return { ...state, phase: "failed", activeAction: null, readFailed: true }
  }
  if (event.type === "branch_selected") return { ...state, selectedBranch: event.branch }
  if (event.type === "confirmation_requested") return { ...state, pendingConfirmation: event.action }
  if (event.type === "confirmation_cancelled") return { ...state, pendingConfirmation: null }
  if (event.type === "mutation_started") {
    return {
      ...state,
      phase: "running",
      activeAction: event.action,
      pendingConfirmation: null,
      resultMessage: null,
      errorMessage: null,
      errorDetail: null,
    }
  }
  if (event.type === "mutation_succeeded") {
    return {
      ...state,
      phase: "succeeded",
      repository: event.state,
      selectedBranch: event.state.currentBranch,
      activeAction: null,
      resultMessage: event.message,
      errorMessage: null,
      readFailed: false,
    }
  }
  if (event.type === "mutation_failed") {
    return {
      ...state,
      phase: "failed",
      repository: event.state || state.repository,
      activeAction: null,
      resultMessage: null,
      errorMessage: event.message,
      errorDetail: event.detail ?? null,
    }
  }
  return { ...state, phase: state.repository ? "ready" : "idle", resultMessage: null, errorMessage: null, errorDetail: null }
}

export function resolveCodevalancheStudioActivityGitActionGate(
  state: CodevalancheStudioActivityGitRepositoryState | null,
  action: CodevalancheStudioActivityGitActionName,
  input: { branchName?: string; confirmedDefaultBranch?: boolean } = {},
): CodevalancheStudioActivityGitActionGate {
  const deny = (code: string, message: string, confirmable = false): CodevalancheStudioActivityGitActionGate => ({
    allowed: false,
    code,
    message,
    confirmable,
  })
  if (action === "init") {
    return state?.initialized
      ? deny("repository_already_initialized", "This workspace is already a Git repository.")
      : { allowed: true, code: "allowed", message: null, confirmable: false }
  }
  if (!state?.initialized) return deny("repository_not_initialized", "Initialize Git first.")
  if (state.detached && ["commit", "commit_and_push", "push", "pull"].includes(action)) {
    return deny("detached_head", "Check out a branch first.")
  }
  if ((action === "commit" || action === "commit_and_push") && !state.dirty) {
    return deny("no_changes", "There are no changes to commit.")
  }
  if ((action === "push" || action === "commit_and_push" || action === "pull" || action === "fetch") && state.remotes.length === 0) {
    return deny("remote_not_configured", "Configure a named Git remote first.")
  }
  if (action === "push" && !state.headSha) {
    return deny("no_commits", "Create a commit before pushing.")
  }
  if (action === "create_branch" && !input.branchName?.trim()) {
    return deny("branch_name_required", "Enter a branch name.")
  }
  if (action === "checkout_branch") {
    const named = state.branches.filter((candidate) => candidate.name === input.branchName)
    const branch = named.find((candidate) => candidate.kind === "local") ?? named[0]
    if (!branch) return deny("branch_not_found", "Choose a local branch.")
    if (branch.current) return deny("branch_already_checked_out", `${branch.name} is already checked out.`)
    if (branch.worktreePath && branch.worktreePath !== state.repositoryRoot) {
      return deny("branch_checked_out_in_other_worktree", `${branch.name} is open in ${branch.worktreePath}.`)
    }
  }
  if ((action === "pull" || action === "checkout_branch") && state.dirty) {
    return deny("dirty_worktree", "Commit or discard local changes first.")
  }
  if (["commit", "commit_and_push", "push", "pull"].includes(action)
    && state.defaultBranch
    && (state.currentBranch === state.defaultBranch
      || ((action === "push" || action === "commit_and_push")
        && state.remotes.some(remote => state.upstream === `${remote}/${state.defaultBranch}`)))
    && !input.confirmedDefaultBranch) {
    return deny(
      "default_branch_confirmation_required",
      `Confirm this action on ${state.defaultBranch}.`,
      true,
    )
  }
  return { allowed: true, code: "allowed", message: null, confirmable: false }
}

export function resolveCodevalancheStudioActivityGitActionAffordance(
  state: CodevalancheStudioActivityGitRepositoryState | null,
  action: CodevalancheStudioActivityGitActionName,
  input: {
    busy?: boolean
    branchName?: string
    commitMessage?: string
    confirmedDefaultBranch?: boolean
  } = {},
): CodevalancheStudioActivityGitActionAffordance {
  if (input.busy) {
    return {
      disabled: true,
      code: "git_busy",
      reason: studioT("studio.git.waitForAction"),
    }
  }
  if (
    state?.initialized
    && (action === "commit" || action === "commit_and_push")
    && !input.commitMessage?.trim()
  ) {
    return {
      disabled: true,
      code: "commit_message_required",
      reason: studioT("studio.git.enterCommitMessage"),
    }
  }
  const gate = resolveCodevalancheStudioActivityGitActionGate(state, action, input)
  return {
    disabled: !gate.allowed && !gate.confirmable,
    code: gate.code,
    reason: gate.message,
  }
}

/** Fast picker feedback only. The mutation still runs Git check-ref-format. */
export function resolveCodevalancheStudioActivityBranchCreation(
  state: CodevalancheStudioActivityGitRepositoryState,
  requestedName: string,
  branchPrefix?: string | null,
): string | null {
  const requested = requestedName.trim()
  if (!requested || requested === "@" || requested === "HEAD" || requested.startsWith("-")) return null
  // Check the typed name before prefixing too: a prefix must not disguise a
  // malformed name. No subprocess or server request runs while a person types.
  const valid = (name: string) => name.length <= 255 && !/[~^:?*]/u.test(name) && !name.includes("[") && !name.includes("\\")
    && [...name].every((character) => character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127)
    && !name.includes("..") && !name.includes("@{") && !name.endsWith(".")
    && name.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"))
  if (!valid(requested)) return null
  const prefix = branchPrefix?.trim().replace(/\/+$/u, "")
  const name = prefix && !requested.startsWith(`${prefix}/`) ? `${prefix}/${requested}` : requested
  if (!valid(name)) return null
  if (state.branches.some((branch) => branch.kind === "local" && (branch.name === name || branch.name.startsWith(`${name}/`) || name.startsWith(`${branch.name}/`)))) return null
  return name
}

/** Visible actions are runnable gates, with a reason to commit, push or pull. */
export function resolveCodevalancheStudioActivityVisibleGitActions(
  state: CodevalancheStudioActivityGitRepositoryState | null,
  input: { busy?: boolean } = {},
): CodevalancheStudioActivityGitActionName[] {
  if (!state?.initialized || input.busy) return []
  return (["commit", "push", "pull", "fetch"] as const).filter((action) => {
    const gate = resolveCodevalancheStudioActivityGitActionGate(state, action)
    if (!gate.allowed && !gate.confirmable) return false
    if (action === "push") return state.ahead > 0 || !state.upstream
    if (action === "pull") return state.behind > 0 && Boolean(state.upstream)
    return true
  })
}

export type CodevalancheStudioPullRequestFailedCheck = { name: string; detailsUrl?: string | null; workflowName?: string | null }

/** `gh run view` for a GitHub Actions run (and job) link; null for any other link. */
function readGithubActionsLogCommand(url: string): string | null {
  const match = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/(\d{1,20})(?:\/jobs?\/(\d{1,20}))?(?:[/?#]\S*)?$/u.exec(url.trim())
  if (!match) return null
  return `gh run view ${match[1]}${match[2] ? ` --job ${match[2]}` : ""} --log-failed`
}

export function buildCodevalancheStudioActivityPullRequestFixPrompt(input: {
  number: number
  title: string
  headBranch: string
  baseBranch: string
  conflictState: "conflicting" | "mergeable" | "unknown"
  failedChecks: Array<string | CodevalancheStudioPullRequestFailedCheck>
  reviewComments: Array<{ path: string | null; line: number | null; body: string }>
  reviewCommentsIncomplete?: boolean
}) {
  const lines = [
    `Fix pull request #${input.number}: ${input.title}`,
    `Branch: ${input.headBranch} -> ${input.baseBranch}`,
  ]
  if (input.conflictState === "conflicting") lines.push("Resolve the reported merge conflicts without discarding local work.")
  if (input.failedChecks.length) {
    const checks = input.failedChecks.slice(0, 20).map((check) => typeof check === "string" ? { name: check } : check)
    lines.push(`Failing checks: ${excerptCodevalancheText(checks.map((check) => check.name).join(", "), 2_000)}.`)
    if (input.failedChecks.length > checks.length) lines.push(`… and ${input.failedChecks.length - checks.length} more failing checks`)
    // Fix CI (step 2): the agent starts from each check's own log, not from its name.
    const linked = checks.filter((check) => check.detailsUrl)
    for (const check of linked) {
      lines.push(`- ${check.name}${check.workflowName ? ` (${check.workflowName})` : ""}: ${check.detailsUrl}`)
      const log = readGithubActionsLogCommand(check.detailsUrl!)
      if (log) lines.push(`  Failure log: ${log}`)
    }
    if (linked.length) lines.push("Read the failure logs first, then fix the cause of each failure and run the same checks locally where possible.")
  }
  const footer = "Run focused checks and summarize every change and unresolved blocker."
  if (input.reviewComments.length) {
    lines.push("Address these review comments:")
    // From the oldest to the newest: the last remarks are the ones still open.
    const comments = input.reviewComments.slice(-20)
    const remaining = input.reviewComments.length - comments.length
    const omission = remaining ? `… and ${remaining} more review comments, older than these` : ""
    const locations = comments.map((comment) => comment.path ? `${comment.path}${comment.line ? `:${comment.line}` : ""}` : "General")
    const fixedSize = [...lines, ...locations.map((location) => `- ${location}: `), ...(omission ? [omission] : []), footer].join("\n").length
    let available = Math.max(0, 12_000 - fixedSize)
    for (const [index, comment] of comments.entries()) {
      const location = comment.path ? `${comment.path}${comment.line ? `:${comment.line}` : ""}` : "General"
      const formatted = comment.body.replace(/\n/g, "\n  ")
      const body = excerptCodevalancheText(formatted, Math.floor(available / (comments.length - index)))
      available -= body.length
      lines.push(`- ${location}: ${body}`)
    }
    if (omission) lines.push(omission)
  }
  if (input.reviewCommentsIncomplete) lines.push(`Some review comments could not be read here. Read them on the pull request itself (gh pr view ${input.number} --comments) before you finish.`)
  lines.push(footer)
  return lines.join("\n")
}
