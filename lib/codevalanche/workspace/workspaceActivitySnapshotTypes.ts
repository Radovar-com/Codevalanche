import type { CodevalancheWorkspaceActivityEnvironmentSnapshot } from "./workspaceActivityReadContract.ts"
import type { CodevalancheWorkspaceActivityGitState } from "./workspaceActivityGit.ts"
import type { CodevalancheWorkspaceActivityPullRequestReadModel } from "./workspaceActivityPullRequest.ts"
import type { CodevalancheActivityPullRequestRead } from "../../contracts/workspace/workspaceActivityPullRequestReadContract.ts"

/** Browser-safe DTO. Per-file status and numstat remain on the server. */
export type CodevalancheWorkspaceActivitySnapshotRead =
  | {
    status: "ready"
    workspaceId: string
    generatedAt: string
    activity: CodevalancheWorkspaceActivityEnvironmentSnapshot
    git: CodevalancheWorkspaceActivityGitState
    pullRequest: CodevalancheWorkspaceActivityPullRequestReadModel
    /** Independent PR freshness; local Git may remain fresh when GitHub is slow. */
    pullRequestRead?: CodevalancheActivityPullRequestRead
    counts: {
      /** Unique paths reported by Git, including one entry per collapsed directory. */
      changedFileCount: number
      /** `lower_bound` means normal untracked reporting collapsed a directory. */
      completeness: "exact" | "lower_bound"
    }
  }
  | {
    status: "unavailable"
    workspaceId: string
    reason: "slow" | "git_unavailable" | "output_limit"
  }
