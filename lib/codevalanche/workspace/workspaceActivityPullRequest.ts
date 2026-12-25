export type CodevalancheWorkspaceActivityPullRequestCheck = {
  name: string
  status: string
  conclusion: string | null
  url: string | null
  source?: string | null
  appName?: string
}

type CodevalancheWorkspaceActivityPullRequestComment = {
  id: number
  kind: "issue" | "review"
  author: string
  body: string
  url: string | null
  createdAt: string | null
  path: string | null
  line: number | null
}

type CodevalancheWorkspaceActivityPullRequest = {
  number: number
  title: string
  url: string
  state: string
  draft: boolean
  author: string
  baseBranch: string
  headBranch: string
  headSha: string
  conflictState: "conflicting" | "mergeable" | "unknown"
  mergeBlocked?: boolean
  checks: CodevalancheWorkspaceActivityPullRequestCheck[]
  requestedReviewers?: string[]
  /** The last pages of comments could not be read. */
  reviewCommentsIncomplete?: boolean
  comments: CodevalancheWorkspaceActivityPullRequestComment[]
  commentCount: number
  reviewCommentCount: number
}

export type CodevalancheWorkspaceActivityPullRequestReadModel = {
  available: boolean
  reason: string | null
  repository: { owner: string; repository: string; remote: string; provider?: "gitlab"; forgeOrigin?: string } | null
  pullRequest: CodevalancheWorkspaceActivityPullRequest | null
}
