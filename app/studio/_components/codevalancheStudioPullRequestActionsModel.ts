import { readPrHead } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { gitMergeMethods, gitSettingsDefaults } from "../../../lib/generated/contracts/workspace-routes/git-preferences.ts"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"
import { CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
/**
 * f30b: the two pull-request steps the panel lacked. "Merge #N"
 * with the method the person picks (Settings' merge method first), and one
 * inline comment on a changed line of the pull request, at the commit the
 * person was looking at. The native route runs `gh` as the person.
 */
export type CodevalancheStudioPullRequestMergeMethod = typeof gitMergeMethods[number]

export const CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHODS: readonly CodevalancheStudioPullRequestMergeMethod[] = gitMergeMethods

export const CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHOD_KEYS = {
  merge: "studio.git.merge.methodMerge",
  squash: "studio.git.merge.methodSquash",
  rebase: "studio.git.merge.methodRebase",
} as const satisfies Readonly<Record<CodevalancheStudioPullRequestMergeMethod, string>>

/** The Settings default when it is one GitHub knows, else a plain merge. */
export function resolveCodevalancheStudioPullRequestMergeMethod(setting: string | null | undefined): CodevalancheStudioPullRequestMergeMethod {
  return CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHODS.find((method) => method === setting) ?? gitSettingsDefaults.pullRequestMergeMethod
}

/** Merge is offered on an open pull request that is not a draft (GitHub refuses a draft). */
export function canMergeCodevalancheStudioPullRequest(detail: { readonly state: string; readonly draft: boolean }): boolean {
  return detail.state === "open" && !detail.draft
}

function pullRequestUrl(workspaceId: string, number: number): string {
  return scopeCodevalancheAgentCopyUrl(codevalancheRoutePath("/api/codevalanche/workspaces/:param/pull-requests/:param", workspaceId, String(number)))
}

function post(body: unknown): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
}

/** `headSha`: the commit the person was looking at. GitHub refuses the merge when a newer one was pushed since. */
export function buildCodevalancheStudioPullRequestMergeRequest(workspaceId: string, number: number, method: CodevalancheStudioPullRequestMergeMethod, headSha: string): { url: string; init: RequestInit } {
  return { url: pullRequestUrl(workspaceId, number), init: post({ action: "merge", method, headSha }) }
}

/** Why a merge was refused, as far as the pull request says it now: other commits than the ones seen, or GitHub's own rules. */
export async function readCodevalancheStudioPullRequestMergeRefusal(workspaceId: string, number: number, seenHeadSha: string):
Promise<"studio.snapshot.filesChanged" | "studio.git.merge.failed"> {
  try {
    const response = await requestCodevalancheRoute(pullRequestUrl(workspaceId, number), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS })
    const now = await readPrHead(response, number)
    return typeof now === "string" && now !== seenHeadSha.toLowerCase() ? "studio.snapshot.filesChanged" : "studio.git.merge.failed"
  } catch {
    return "studio.git.merge.failed"
  }
}

export type CodevalancheStudioPullRequestLineCommentDraft = {
  readonly path: string
  readonly line: string
  readonly body: string
}

/** The comment to send, or null while a part is missing (Send stays hidden until then). */
export function readCodevalancheStudioPullRequestLineComment(draft: CodevalancheStudioPullRequestLineCommentDraft): { path: string; line: number; body: string } | null {
  const line = /^\s*[1-9][0-9]{0,6}\s*$/u.test(draft.line) ? Number(draft.line.trim()) : null
  const body = draft.body.trim()
  return draft.path && line !== null && body ? { path: draft.path, line, body } : null
}

export function buildCodevalancheStudioPullRequestLineCommentRequest(
  workspaceId: string,
  number: number,
  commitId: string,
  comment: { path: string; line: number; body: string },
): { url: string; init: RequestInit } {
  return { url: pullRequestUrl(workspaceId, number), init: post({ action: "line_comment", path: comment.path, line: comment.line, commitId, body: comment.body }) }
}

/** The changed files' paths from the PR files route (`statistics.files`), in its order. */
export function readCodevalancheStudioPullRequestChangedPaths(payload: unknown): string[] {
  const files = (payload as { statistics?: { files?: unknown } } | null)?.statistics?.files
  if (!Array.isArray(files)) return []
  return [...new Set(files.flatMap((file) => typeof file?.path === "string" && file.path ? [file.path as string] : []))]
}
