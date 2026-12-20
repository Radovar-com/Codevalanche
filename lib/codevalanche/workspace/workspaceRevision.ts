import type {
  CodevalancheWorkspaceAgentCoordinationFileDiff,
  CodevalancheWorkspaceManifest,
} from "./workspaceSchemas.ts"

type CodevalancheWorkspaceAgentCoordinationRecommendedAction =
  | "continue_after_refresh"
  | "rebase_after_refresh"
  | "ask_user"

export type CodevalancheWorkspaceAgentCoordinationDecision =
  | {
    status: "current"
    action: "continue"
    expectedRevision: string | null
    currentRevision: string
    reason: "no_baseline" | "revision_match" | "non_write_mode"
  }
  | {
    status: "stale_workspace"
    action: "refresh_context"
    expectedRevision: string
    currentRevision: string
    reason: "workspace_changed_since_request"
    message: string
    selectedPath: string | null
    changedPaths: string[]
    overlappingPaths: string[]
    changedFileDiffs: CodevalancheWorkspaceAgentCoordinationFileDiff[]
    recommendation: {
      action: CodevalancheWorkspaceAgentCoordinationRecommendedAction
      reason: "metadata_changed_only" | "independent_paths_changed" | "selected_path_changed"
      summary: string
    }
  }

export function buildCodevalancheWorkspaceRevisionToken(workspace: CodevalancheWorkspaceManifest) {
  const commitRevision = workspace.latestCommitSha?.trim() || "none"
  return `commit:${commitRevision}|updated:${workspace.updatedAt}`
}
