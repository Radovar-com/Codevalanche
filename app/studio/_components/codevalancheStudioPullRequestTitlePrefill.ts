import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { buildCodevalancheStudioGitHistoryUrl, readCodevalancheStudioGitHistory } from "./codevalancheStudioGitHistoryModel.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/**
 * The title a new pull request starts with: the subject of the branch's last
 * commit. Nothing when the history cannot be read; the person
 * types one as before.
 */
export async function prefillCodevalancheStudioPullRequestTitle(
  workspaceId: string,
  apply: (subject: string) => void,
  fetcher: typeof fetch = requestRouteWithin,
): Promise<void> {
  try {
    const response = await fetcher(buildCodevalancheStudioGitHistoryUrl(workspaceId), { cache: "no-store" })
    const body = await response.json() as { ok?: boolean; history?: unknown }
    if (!response.ok || !body.ok) return
    const subject = readCodevalancheStudioGitHistory(body.history)[0]?.subject.trim()
    if (subject) apply(subject)
  } catch {
    // A failed read leaves the title empty.
  }
}
