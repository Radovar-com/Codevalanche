import { useCallback, useEffect, useState } from "react"

import { showToast } from "../../../components/ui/toast"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioDiffLineCommentInput } from "./CodevalancheStudioDiff"
import type { CodevalancheStudioGitChangesSnapshot } from "./codevalancheStudioGitChangesModel"
import { buildCodevalancheStudioPullRequestLineCommentRequest } from "./codevalancheStudioPullRequestActionsModel.ts"

/** The open pull request of the branch in Changes, and a comment sent to it from a line of the diff. */
export function useCodevalancheStudioGitLineComment({ workspaceId, request, openPullRequestUrl, snapshot }: {
  readonly workspaceId: string | null
  readonly request: typeof fetch
  readonly openPullRequestUrl: (workspaceId: string, branch: string) => string
  readonly snapshot: CodevalancheStudioGitChangesSnapshot | null
}) {
  const [lookup, setLookup] = useState<{
    workspaceId: string; branch: string; target: { number: number; headSha: string }
  } | null>(null)
  // The previous branch's pull request stops being offered in the same render, not when the next lookup answers.
  const activeOpenPr = lookup && lookup.workspaceId === workspaceId && lookup.branch === snapshot?.branch ? lookup.target : null
  useEffect(() => {
    if (!workspaceId || !snapshot?.branch) { setLookup(null); return }
    const branch = snapshot.branch
    let cancelled = false
    void request(openPullRequestUrl(workspaceId, branch), { cache: "no-store" })
      .then((res) => res.json().catch(() => null))
      .then((payload: { ok?: boolean; pullRequests?: readonly { number?: number; headRefOid?: string; headSha?: string }[] } | null) => {
        if (cancelled) return
        const pr = payload?.ok ? payload.pullRequests?.[0] : null
        const headSha = pr?.headSha || pr?.headRefOid || snapshot.headSha || ""
        if (pr && typeof pr.number === "number" && headSha) {
          setLookup({ workspaceId, branch, target: { number: pr.number, headSha } })
        } else {
          setLookup(null)
        }
      })
      .catch(() => { if (!cancelled) setLookup(null) })
    return () => { cancelled = true }
  }, [openPullRequestUrl, request, snapshot?.branch, snapshot?.headSha, workspaceId])

  const addDiffLineComment = useCallback(async (comment: CodevalancheStudioDiffLineCommentInput): Promise<boolean> => {
    if (!workspaceId || !activeOpenPr) return false
    const commentRequest = buildCodevalancheStudioPullRequestLineCommentRequest(workspaceId, activeOpenPr.number, activeOpenPr.headSha, comment)
    try {
      const response = await request(commentRequest.url, commentRequest.init)
      const payload = await response.json().catch(() => null) as { ok?: unknown } | null
      const ok = response.ok && payload?.ok === true
      showToast(ok ? { kind: "success", message: studioT("studio.git.lineComment.sent") } : { kind: "error", message: studioT("studio.git.lineComment.failed") })
      return ok
    } catch {
      showToast({ kind: "error", message: studioT("studio.git.lineComment.failed") })
      return false
    }
  }, [activeOpenPr, request, workspaceId])

  return { activeOpenPr, addDiffLineComment }
}
