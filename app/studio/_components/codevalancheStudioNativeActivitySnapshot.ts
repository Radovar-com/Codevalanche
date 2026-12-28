import type { CodevalancheWorkspaceActivitySnapshotRead } from "../../../lib/codevalanche/workspace/workspaceActivitySnapshotTypes.ts"
import { sameActivityCheckout, type CheckoutActivity } from "../../../lib/codevalanche/workspace/git/readActivitySnapshot.ts"

type ReadySnapshot = Extract<CodevalancheWorkspaceActivitySnapshotRead, { status: "ready" }>

/**
 * The desktop's two Activity reads (`view=activity`, `view=activity-git`) as the one ready snapshot
 * the panel draws. The pull request is read separately on the desktop (`nativePullRequest`), so the
 * snapshot says nothing about it. Null when either read is not what the desktop sends.
 */
export function composeCodevalancheStudioNativeActivitySnapshot(input: {
  workspaceId: string
  activity: CheckoutActivity
  git: ReadySnapshot["git"] | null
}): ReadySnapshot | null {
  const { activity, git } = input
  if (!git || !sameActivityCheckout(activity, git)) return null
  const changedFileCount = activity.changedFileCount ?? 0
  return {
    status: "ready", workspaceId: input.workspaceId, generatedAt: activity.generatedAt, activity: { ...activity, changedFileCount }, git,
    pullRequest: { available: false, reason: null, repository: null, pullRequest: null },
    counts: { changedFileCount, completeness: activity.changedFileCount === undefined ? "lower_bound" : "exact" },
  }
}
