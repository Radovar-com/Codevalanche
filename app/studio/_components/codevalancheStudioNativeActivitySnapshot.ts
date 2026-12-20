import type { CodevalancheWorkspaceActivitySnapshotRead } from "../../../lib/codevalanche/workspace/workspaceActivitySnapshotTypes.ts"

type ReadySnapshot = Extract<CodevalancheWorkspaceActivitySnapshotRead, { status: "ready" }>

/**
 * The desktop's two Activity reads (`view=activity`, `view=activity-git`) as the one ready snapshot
 * the panel draws. The pull request is read separately on the desktop (`nativePullRequest`), so the
 * snapshot says nothing about it. Null when either read is not what the desktop sends.
 */
export function composeCodevalancheStudioNativeActivitySnapshot(input: {
  workspaceId: string
  activity: unknown
  git: unknown
}): ReadySnapshot | null {
  const activity = input.activity as ReadySnapshot["activity"] | null
  const git = input.git as ReadySnapshot["git"] | null
  if (!activity || typeof activity !== "object" || typeof activity.generatedAt !== "string" || typeof activity.isGitRepo !== "boolean") return null
  if (!git || typeof git !== "object" || typeof git.initialized !== "boolean") return null
  const changedFileCount = typeof activity.changedFileCount === "number" ? activity.changedFileCount : 0
  return {
    status: "ready", workspaceId: input.workspaceId, generatedAt: activity.generatedAt, activity, git,
    pullRequest: { available: false, reason: null, repository: null, pullRequest: null },
    counts: { changedFileCount, completeness: "exact" },
  }
}
