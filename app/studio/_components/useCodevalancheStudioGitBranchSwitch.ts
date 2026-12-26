import { useCallback, useRef } from "react"

import { joinCodevalancheFailureDetail } from "../../../lib/agent/codevalancheUserFacingFailure.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { codevalancheStudioIgnoredFilesNotice } from "./codevalancheStudioActivityGitModel.ts"
import type { CodevalancheStudioGitChangesSnapshot } from "./codevalancheStudioGitChangesModel"

/**
 * Switches to the branch chosen in the Branches tab: the same checkout as in
 * Activity, which refuses while there are changes that are not committed.
 */
export function useCodevalancheStudioGitBranchSwitch(input: {
  readonly workspaceId: string | null
  readonly request: typeof fetch
  readonly url: (workspaceId: string) => string
  readonly snapshot: CodevalancheStudioGitChangesSnapshot | null
  readonly busy: boolean
  readonly onStart: () => void
  readonly onSwitched: () => Promise<void>
  readonly onRefused: (message: string, detail: string | null) => void
  readonly onEnd: () => void
}): (refName: string) => Promise<void> {
  const latest = useRef(input)
  latest.current = input
  return useCallback(async (refName) => {
    const { workspaceId, request, url, snapshot, busy, onStart } = latest.current
    if (!workspaceId || busy || !snapshot) return
    onStart()
    try {
      const response = await request(
        url(workspaceId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({
            surface: "activity_git", action: "checkout_branch", name: refName.replace(/^refs\/(?:heads|remotes)\//u, ""),
            expectedRepositoryRoot: snapshot.repositoryRoot, expectedBranch: snapshot.branch ?? null, expectedHeadSha: snapshot.headSha,
          }),
        },
      )
      const body = await response.json() as { ok?: boolean; code?: string; error?: string; result?: { ok?: boolean; code?: string; message?: string; detail?: string | null; files?: readonly string[] } }
      if (!response.ok || !body.ok || body.result?.ok === false) {
        const code = body.result?.code ?? body.code ?? null
        const notice = code === "dirty_worktree" ? "studio.git.switchBranchNeedsCleanTree"
          : code === "commits_on_no_branch" ? "studio.git.commitsOnNoBranch"
          : code === "status_stale" ? "studio.projects.errors.changed" : null
        const files = code === "ignored_files_in_the_way" ? codevalancheStudioIgnoredFilesNotice(body.result?.files) : null
        if (files) return latest.current.onRefused(files, null)
        latest.current.onRefused(studioT(notice ?? "studio.git.actionFailed"),
          notice ? null : joinCodevalancheFailureDetail(code, body.result?.detail ?? body.result?.message ?? body.error))
        return
      }
      await latest.current.onSwitched()
    } catch {
      latest.current.onRefused(studioT("studio.git.updateUnreachable"), null)
    } finally {
      latest.current.onEnd()
    }
  }, [])
}
