import type { CodevalancheTrackedAppStateWarning } from "./git/gitTrackedAppState.ts"
import type { CodevalancheGitDiffTotals } from "./git/gitStatusDiffTotals.ts"

/** Workspace Git result types, error identity and input contracts shared by the workbench. */
export type CodevalancheWorkspaceGitErrorCode =
  | "repository_not_initialized"
  | "inside_another_repository"
  | "path_invalid"
  | "path_through_link"
  | "path_check_failed"
  | "path_not_changed"
  | "paths_required"
  | "unborn_head"
  | "status_stale"
  | "commit_message_invalid"
  | "nothing_staged"
  | "private_page_staged"
  | "commit_verification_failed"
  | "discard_confirmation_required"
  | "hunk_stale"
  | "hunk_unavailable"
  | "group_invalid"
  /** No trusted `git` executable on this computer's PATH. */
  | "git_not_installed"
  | "git_executable_changed"
  | "git_inspection_failed"
  | "git_dubious_ownership"
  | "git_timed_out"

/**
 * The sterile runner's refusal when it finds no trusted `git` on PATH
 * (`codevalancheSterileGitRuntime.ts`). Read here so a missing Git is named
 * rather than mistaken for "this folder is not a repository".
 */
const CODEVALANCHE_GIT_EXECUTABLE_NOT_FOUND = "codevalanche_git_trusted_executable_not_found"

export function isCodevalancheGitExecutableMissing(error: unknown): boolean {
  return error instanceof Error && error.message === CODEVALANCHE_GIT_EXECUTABLE_NOT_FOUND
}

export function classifyCodevalancheGitAvailabilityError(error: unknown): CodevalancheWorkspaceGitError | null {
  if (isCodevalancheGitExecutableMissing(error)) return new CodevalancheWorkspaceGitError("git_not_installed", "Git is not installed on this computer.")
  if (error instanceof Error && error.message === "codevalanche_git_trusted_executable_changed") {
    return new CodevalancheWorkspaceGitError("git_executable_changed", "Git changed while the application was running. Restart Codevalanche to use the updated Git executable.")
  }
  return null
}

/** Project opening and Activity can proceed without Git. Git surfaces retain
 * these typed errors; filesystem/containment errors are never swallowed. */
export function isOptionalCodevalancheGitInspectionFailure(error: unknown): boolean {
  if (classifyCodevalancheGitAvailabilityError(error)) return true
  if (error instanceof Error && (error as { code?: unknown }).code === "git_version_unsupported") return true
  return error instanceof CodevalancheWorkspaceGitError && [
    "git_not_installed", "git_executable_changed", "git_dubious_ownership", "git_timed_out", "git_inspection_failed",
  ].includes(error.code)
}

/**
 * Refusals the Changes workbench can act on. Every one names what the user must
 * do next; none of them is a silent fallback to a different repository, path,
 * or index state.
 */
export class CodevalancheWorkspaceGitError extends Error {
  readonly code: CodevalancheWorkspaceGitErrorCode
  readonly repositoryRoot?: string

  constructor(code: CodevalancheWorkspaceGitErrorCode, detail: string, repositoryRoot?: string) {
    super(code === "inside_another_repository" ? detail : `codevalanche_workspace_git_${code}: ${detail}`)
    this.name = "CodevalancheWorkspaceGitError"
    this.code = code
    this.repositoryRoot = repositoryRoot
  }
}

export type CodevalancheWorkspaceGitChangeGroup = "staged" | "unstaged" | "untracked"

export type CodevalancheWorkspaceGitChange = {
  /** Repository-relative, forward slashes, exactly as Git reports it. */
  readonly path: string
  /** Git's index column; a space means the index matches HEAD. */
  readonly indexStatus: string
  /** Git's worktree column; a space means the worktree matches the index. */
  readonly worktreeStatus: string
  readonly renamedFrom: string | null
}

export type CodevalancheWorkspaceGitStatus = {
  readonly trackedAppStateWarning?: CodevalancheTrackedAppStateWarning | null
  readonly repositoryRoot: string
  readonly headSha: string | null
  readonly branch: string | null
  readonly detached: boolean
  readonly upstream: string | null
  readonly ahead: number | null
  readonly behind: number | null
  /**
   * The three groups are independent readings of one file, not a partition: a
   * file staged and then edited again truthfully appears in both `staged` and
   * `unstaged`, because both statements are true of it.
   */
  readonly staged: readonly CodevalancheWorkspaceGitChange[]
  readonly unstaged: readonly CodevalancheWorkspaceGitChange[]
  readonly untracked: readonly CodevalancheWorkspaceGitChange[]
  /**
   * Content fingerprint of everything the user could have reviewed: HEAD, the
   * porcelain grouping, both diffs, and stable untracked content identities.
   * Any external working-tree or index
   * mutation changes it, which is what makes a later action provably stale.
   */
  readonly statusToken: string
  /**
   * Exact per-file line counts from `git diff --numstat -z`, staged and
   * unstaged. Not derived from the patches above and not estimated: a surface
   * that shows "+12 −3" must be showing Git's own arithmetic.
   *
   * `null` means the totals could not be read, which is NOT the same as zero
   * and must never be rendered as "no changes".
   */
  readonly diffTotals: CodevalancheWorkspaceGitDiffTotals | null
}

export type CodevalancheWorkspaceGitDiffTotals = {
  readonly staged: CodevalancheGitDiffTotals
  readonly unstaged: CodevalancheGitDiffTotals
}

export type CodevalancheWorkspaceGitCommit = {
  sha: string
  message: string
  createdAt: string
}

export type CodevalancheWorkspaceGitRepositoryState = {
  containingRepositoryRoot?: string
  initialized: boolean
  headSha: string | null
  repositoryRoot: string | null
  /**
   * Present only when the folder is "not a repository" because Git itself is
   * not installed. R3-14 (lane B4): the two used to be one answer, so a PC
   * without Git was offered "Initialize Git", which failed, said "Try again",
   * and failed again — forever.
   */
  gitMissing?: true
}

export const CODEVALANCHE_WORKSPACE_GIT_COMMIT_MESSAGE_MAX_BYTES = 4096

export function assertWorkspaceGitCommitMessage(candidate: unknown): string {
  const value = typeof candidate === "string" ? candidate.trim() : ""
  if (value.length === 0) {
    throw new CodevalancheWorkspaceGitError(
      "commit_message_invalid",
      "Enter a commit message before committing.",
    )
  }
  if (Buffer.byteLength(value, "utf8") > CODEVALANCHE_WORKSPACE_GIT_COMMIT_MESSAGE_MAX_BYTES) {
    throw new CodevalancheWorkspaceGitError(
      "commit_message_invalid",
      `A commit message must be at most ${CODEVALANCHE_WORKSPACE_GIT_COMMIT_MESSAGE_MAX_BYTES} bytes.`,
    )
  }
  if (value.includes("\0")) {
    throw new CodevalancheWorkspaceGitError(
      "commit_message_invalid",
      "A commit message cannot contain a null byte.",
    )
  }
  return value
}

/**
 * Accepts only a repository-relative path Git will read as a pathspec.
 *
 * Rejects absolute paths, parent traversal, and — the reason this is a guard
 * rather than a trim — any value Git would parse as an option. `--` separators
 * at the call sites are the second layer, not the only one.
 */
export function assertWorkspaceGitRepositoryRelativePath(candidate: unknown): string {
  const value = typeof candidate === "string" ? candidate : ""
  const normalized = value.replace(/\\/g, "/")
  if (
    normalized.trim().length === 0 ||
    normalized.length > 1024 ||
    normalized.startsWith("-") ||
    normalized.startsWith("/") ||
    normalized.startsWith(":") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === ".") ||
    /[\0\r\n]/.test(normalized)
  ) {
    throw new CodevalancheWorkspaceGitError(
      "path_invalid",
      "A change path must be repository-relative and must not look like a Git option.",
    )
  }
  return normalized
}

/**
 * Refuses to act on a review the repository has moved past.
 *
 * Fails closed on purpose: staging or committing against a status the user
 * never saw would apply bytes nobody reviewed.
 */
export function assertWorkspaceGitStatusToken(input: {
  expected: unknown
  actual: string
}): void {
  if (typeof input.expected !== "string" || input.expected !== input.actual) {
    throw new CodevalancheWorkspaceGitError(
      "status_stale",
      "The workspace changed since this view was loaded. Refresh Changes and review again.",
    )
  }
}
