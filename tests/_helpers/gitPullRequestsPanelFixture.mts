import type { TestContext } from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel, type GitPanelAnswer, type GitPanelRequest } from "./gitPanelMountedFixture.mts"

const entry = `
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioGitPullRequestsPanel } from "@/app/studio/_components/CodevalancheStudioGitPullRequestsPanel"
  import { SonnerToastHost } from "@/app/_components/SonnerToastHost"
  createRoot(document.getElementById("root")).render(<><CodevalancheStudioGitPullRequestsPanel workspaceId="demo" conversationId="chat"/><SonnerToastHost/></>)
`
const summary = (number: number) => ({ number, title: `Change ${number}`, state: "open", draft: false, url: `https://example.invalid/pull/${number}`,
  authorLogin: "dev", headRefName: `feature-${number}`, baseRefName: "main", createdAtIso: "2026-01-01T00:00:00Z", updatedAtIso: "2026-01-01T00:00:00Z", labels: [] })
const detail = (number: number, state = "open") => ({ ...summary(number), state, baseSha: "b".repeat(40), headSha: "a".repeat(40), body: "",
  mergeability: "mergeable", reviewDecision: "none", additions: 1, deletions: 0, changedFiles: 1, commitCount: 1,
  checks: { rollup: "passing", total: 1, passing: 1, failing: 0, pending: 0, skipped: 0, neutral: 0,
    checks: [{ name: "build", state: "success", bucket: "passing", detailsUrl: null, startedAtIso: null, completedAtIso: null, workflowName: null }] }, reviewComments: [] })
const watching = (active: boolean) => ({ active, lastTickAt: null, lastPlan: null, pendingFix: null, merged: null, lastError: null })
const settings = { createDraftPullRequests: true, branchPrefix: "", watchAndFixPullRequests: true, autoMergeWhenReady: true, pullRequestMergeMethod: "merge" }

export type PullRequestsEngine = {
  merged: boolean
  watchActive: boolean
  open: number
  special?: (request: GitPanelRequest) => GitPanelAnswer | undefined | Promise<GitPanelAnswer | undefined>
}
/** Shapes of codevalanche-workspace-github/src/lib.rs (pull_requests) and watches.rs (handle). */
async function answer(engine: PullRequestsEngine, request: GitPanelRequest): Promise<GitPanelAnswer> {
  const special = await engine.special?.(request)
  if (special) return special
  const { method, path, query, body } = request
  if (path.endsWith("/watch")) {
    if (method === "POST") engine.watchActive = body!.action === "start"
    return { body: { ok: true, watch: watching(engine.watchActive) } }
  }
  if (path.endsWith("/files")) return { status: 502, body: { ok: false, code: "provider_failed", error: "gh failed" } }
  const one = /\/pull-requests\/(\d+)$/u.exec(path)
  if (one && method === "POST") { engine.merged = body!.action === "merge"; return { body: { ok: true, localSync: { synced: false } } } }
  if (one) return { body: { ok: true, pullRequest: detail(Number(one[1]), engine.merged ? "merged" : "open") } }
  if (path.endsWith("/pull-requests") && method === "POST") return { status: 201, body: { ok: true, pullRequest: { url: "https://example.invalid/pull/99", template: null } } }
  if (path.endsWith("/pull-requests") && query.view === "template") return { body: { ok: true, template: null, body: "", canGenerate: false } }
  if (path.endsWith("/pull-requests")) {
    // boundary.rs `limit`: 30 when it is not asked for, 100 at most.
    const rows = Array.from({ length: Math.min(engine.open, Math.min(100, Number(query.limit ?? 30))) }, (_, index) => summary(engine.open - index))
    const shown = engine.merged ? [] : rows
    return { body: { ok: true, state: "open", count: shown.length, pullRequests: shown } }
  }
  if (query.view === "settings") return { body: { ok: true, settings: { effective: settings } } }
  if (query.view === "activity-git") return { body: { ok: true, state: { currentBranch: "feature", defaultBranch: "main" } } }
  if (query.view === "changes") return { body: { ok: true, changes: { statusToken: "t", staged: [], unstaged: [], untracked: [] } } }
  return { status: 404, body: { ok: false } }
}

/** The real pull requests panel over that engine. */
export async function preparePullRequestsPanel(t: TestContext) {
  const script = await bundleGitPanel(entry)
  const browser = await launchGitPanelBrowser(t)
  return async (engine: PullRequestsEngine) => {
    const mounted = await mountGitPanel(browser, script, request => answer(engine, request))
    return { ...mounted, toggle: mounted.page.getByTestId("git-pull-request-watch-toggle"), status: mounted.page.getByTestId("git-pull-request-watch-status") }
  }
}
