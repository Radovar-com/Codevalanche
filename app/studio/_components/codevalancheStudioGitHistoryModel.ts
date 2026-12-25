// f44b (pas 2, noaptea 20 nov 2026): the History tab of the Git pane, a
// "diff by commit". Pure: the commit rows and the three requests the tab makes.
import { buildCodevalancheStudioGitReadUrl, type CodevalancheStudioGitCompareFile } from "./codevalancheStudioGitBranchCompareModel.ts"

export type CodevalancheStudioGitHistoryCommit = {
  readonly sha: string
  readonly createdAt: string
  readonly author: string
  readonly subject: string
}

export type CodevalancheStudioGitCommitFiles = {
  readonly sha: string
  readonly files: readonly CodevalancheStudioGitCompareFile[]
  readonly filesChanged: number
  readonly linesAdded: number
  readonly linesDeleted: number
}

/** Keeps only well-formed rows: a 40- or 64-hex id; missing text fields become empty. */
export function readCodevalancheStudioGitHistory(value: unknown): readonly CodevalancheStudioGitHistoryCommit[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((row) => {
    const record = row as Partial<Record<keyof CodevalancheStudioGitHistoryCommit, unknown>> | null
    if (!record || typeof record.sha !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(record.sha)) return []
    return [{
      sha: record.sha,
      createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
      author: typeof record.author === "string" ? record.author : "",
      subject: typeof record.subject === "string" ? record.subject : "",
    }]
  })
}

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
  return buildCodevalancheStudioGitReadUrl(workspaceId, new URLSearchParams({ view: "history", skip: String(skip) }))
}

export function buildCodevalancheStudioGitHistoryUrl(workspaceId: string, sha?: string, path?: string): string {
  const query = new URLSearchParams(
    sha === undefined ? { view: "history" }
      : path === undefined ? { view: "commit-files", sha }
      : { view: "commit-diff", sha, path },
  )
  return buildCodevalancheStudioGitReadUrl(workspaceId, query)
}
