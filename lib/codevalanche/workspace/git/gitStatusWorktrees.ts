type CodevalancheGitWorktreeLock = {
  readonly locked: true
  readonly reason: string | null
}

type CodevalancheGitWorktreePrunable = {
  readonly prunable: true
  readonly reason: string | null
}

export type CodevalancheGitWorktreeEntry = {
  /** Absolute, exactly as Git reported it (Git uses forward slashes here). */
  readonly path: string
  /** `null` for a bare worktree, which has no checked-out commit. */
  readonly headOid: string | null
  /** Full ref name, e.g. `refs/heads/main`. `null` when detached or bare. */
  readonly branch: string | null
  readonly detached: boolean
  readonly bare: boolean
  readonly locked: CodevalancheGitWorktreeLock | null
  readonly prunable: CodevalancheGitWorktreePrunable | null
}

export type CodevalancheGitRefScope = "local" | "remote" | "tag" | "other"

export type CodevalancheGitRefEntry = {
  readonly refName: string
  /** `refs/heads/x` → `x`; `refs/remotes/origin/x` → `origin/x`. */
  readonly shortName: string
  readonly scope: CodevalancheGitRefScope
  readonly objectName: string
  readonly objectType: string
  readonly upstream: string | null
  /** True for the ref HEAD points at in the worktree Git was asked from. */
  readonly isHead: boolean
  readonly committerDateIso: string | null
  readonly subject: string
}

type CodevalancheGitBranchEntry = CodevalancheGitRefEntry & {
  /** Absolute path of the worktree that has this branch checked out. */
  readonly checkedOutInWorktree: string | null
}

export type CodevalancheGitBranchReadModel = {
  readonly branches: readonly CodevalancheGitBranchEntry[]
  readonly remoteBranches: readonly CodevalancheGitRefEntry[]
  readonly tags: readonly CodevalancheGitRefEntry[]
  readonly worktrees: readonly CodevalancheGitWorktreeEntry[]
}
