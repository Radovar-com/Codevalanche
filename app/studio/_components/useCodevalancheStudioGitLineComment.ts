import { readPrAcknowledgement, readBranchPr } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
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
    workspaceId: string; branch: string; readAtHead: string | null
    target: { number: number; headSha: string }
  } | null>(null)
  // Hide a previous target during render, before the next effect starts.
  const activeOpenPr = lookup && lookup.workspaceId === workspaceId && lookup.branch === snapshot?.branch &&
    lookup.readAtHead === snapshot.headSha ? lookup.target : null
  useEffect(() => {
    if (!workspaceId || !snapshot?.branch) { setLookup(null); return }
    const branch = snapshot.branch
    let cancelled = false
    void request(openPullRequestUrl(workspaceId, branch), { cache: "no-store" })
      .then((res) => readBranchPr(res, branch))
      .then((payload) => {
        if (cancelled) return
        const pr = payload?.match
        const headSha = pr?.headSha || pr?.headRefOid || snapshot.headSha || ""
        if (pr && headSha && (!snapshot.headSha || headSha === snapshot.headSha)) {
          setLookup({ workspaceId, branch, readAtHead: snapshot.headSha, target: { number: pr.number, headSha } })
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
      const ok = await readPrAcknowledgement(response)
      showToast(ok ? { kind: "success", message: studioT("studio.git.lineComment.sent") } : { kind: "error", message: studioT("studio.git.lineComment.failed") })
      return ok
    } catch {
      showToast({ kind: "error", message: studioT("studio.git.lineComment.failed") })
      return false
    }
  }, [activeOpenPr, request, workspaceId])

  return { activeOpenPr, addDiffLineComment }
}
