import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readGitPage, requestGitView } from "../../../lib/codevalanche/workspace/git/readGitViews.ts"
import { buildCodevalancheStudioGitHistoryUrl } from "./codevalancheStudioGitHistoryModel.ts"

/**
 * The title a new pull request starts with: the subject of the branch's last
 * commit. Nothing when the history cannot be read; the person
 * types one as before.
 */
export async function prefillCodevalancheStudioPullRequestTitle(
  workspaceId: string,
  apply: (subject: string) => void,
  fetcher: Parameters<typeof requestGitView>[0] = requestCodevalancheRoute,
): Promise<void> {
  let subject: string | undefined
  try {
    const body = await requestGitView(fetcher, buildCodevalancheStudioGitHistoryUrl(workspaceId), readGitPage)
    subject = body.history[0]?.subject.trim()
  } catch {
    // A failed read leaves the title empty.
    return
  }
  if (subject) apply(subject)
}
