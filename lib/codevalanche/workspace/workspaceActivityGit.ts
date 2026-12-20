import type { CodevalancheGitPlainWordsCode } from "./git/gitPlainWords.ts"

type CodevalancheWorkspaceActivityGitProgressPhase =
  | "validating"
  | "initializing"
  | "committing"
  | "creating_branch"
  | "checking_out"
  | "fetching"
  | "pulling"
  | "pushing"
  | "refreshing"
  | "complete"

export type CodevalancheWorkspaceActivityGitProgress = {
  phase: CodevalancheWorkspaceActivityGitProgressPhase
  message: string
}

type CodevalancheWorkspaceActivityGitBranch = {
  name: string
  kind: "local" | "remote"
  current: boolean
  upstream: string | null
  worktreePath: string | null
}

export type CodevalancheWorkspaceActivityGitState = {
  initialized: boolean
  /** Present on shared Activity reads; optional for older client fixtures. */
  canInitialize?: boolean
  containingRepositoryRoot?: string | null
  gitMissing?: true
  /** null for the main working directory; the actual root for a linked worktree. */
  worktreePath?: string | null
  metadataAvailability?: { branches: boolean; worktrees: boolean }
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
  branches: CodevalancheWorkspaceActivityGitBranch[]
}

export type CodevalancheWorkspaceActivityGitMutation =
  | { action: "init"; defaultBranch?: string }
  | { action: "commit"; message: string; confirmDefaultBranch?: boolean }
  | { action: "push"; remote?: string; setUpstream?: boolean; confirmDefaultBranch?: boolean }
  | { action: "pull"; remote?: string; confirmDefaultBranch?: boolean }
  | { action: "commit_and_push"; message: string; remote?: string; setUpstream?: boolean; confirmDefaultBranch?: boolean }
  | { action: "fetch"; remote?: string }
  | { action: "create_branch"; name: string; checkout?: boolean; applyPrefix?: boolean }
  | { action: "checkout_branch"; name: string }

/**
 * The Git preferences a mutation honours. Resolved by the caller (the route)
 * from the settings authority plus the workspace's overrides; this module never
 * reads settings itself, so a test can drive every policy without a file.
 */
export type CodevalancheWorkspaceActivityGitPolicy = {
  /** Prepended to a created branch unless the mutation says `applyPrefix: false`. */
  readonly branchPrefix?: string
  /** Pushes carry `--force-with-lease` against the last observed remote tip. */
  readonly forcePushWithLease?: boolean
}

export type CodevalancheWorkspaceActivityGitMutationResult = {
  ok: boolean
  code: string
  message: string
  state: CodevalancheWorkspaceActivityGitState
  /** Every phase the mutation went through, in order, for a surface that shows progress after the fact. */
  progress: CodevalancheWorkspaceActivityGitProgress[]
  /** On failure: Git's own words, so a report can quote them under the plain sentence. */
  detail: string | null
  /** On failure: the plain-words classification of what went wrong. */
  failure: CodevalancheGitPlainWordsCode | null
  /** The push that happened, if one did: what it sent and whether it was leased. */
  push: { remote: string; branch: string; lease: string | null } | null
  /** The branch a create_branch produced after the prefix was applied. */
  createdBranch: string | null
}
