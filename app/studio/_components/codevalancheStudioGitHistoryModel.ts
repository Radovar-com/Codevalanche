// f44b (pas 2, noaptea 20 nov 2026): the History tab of the Git pane, a
// "diff by commit". Pure: the commit rows and the three requests the tab makes.
import { type readGitCommit, type readGitPage } from "../../../lib/codevalanche/workspace/git/readGitViews.ts"
import { gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { buildCodevalancheStudioGitReadUrl } from "./codevalancheStudioGitBranchCompareModel.ts"

export type CodevalancheStudioGitHistoryCommit = ReturnType<typeof readGitPage>["history"][number]
export type CodevalancheStudioGitCommitFiles = ReturnType<typeof readGitCommit>

export function shortCodevalancheStudioGitSha(sha: string): string {
  return sha.slice(0, 7)
}

/** The list with the older commits that came after it; a commit made meanwhile moves them, so none twice. */
export function appendCodevalancheStudioGitHistory(
  shown: readonly CodevalancheStudioGitHistoryCommit[], older: readonly CodevalancheStudioGitHistoryCommit[],
): readonly CodevalancheStudioGitHistoryCommit[] {
  const known = new Set(shown.map((commit) => commit.sha))
  return [...shown, ...older.filter((commit) => !known.has(commit.sha))]
}

export function buildCodevalancheStudioGitOlderHistoryUrl(workspaceId: string, skip: number): string {
  return buildCodevalancheStudioGitReadUrl(workspaceId, new URLSearchParams({ view: gitViews.history, skip: String(skip) }))
}

export function buildCodevalancheStudioGitHistoryUrl(workspaceId: string, sha?: string, path?: string): string {
  const query = new URLSearchParams(
    sha === undefined ? { view: gitViews.history }
      : path === undefined ? { view: gitViews.commit, sha }
      : { view: gitViews.commitDiff, sha, path },
  )
  return buildCodevalancheStudioGitReadUrl(workspaceId, query)
}
