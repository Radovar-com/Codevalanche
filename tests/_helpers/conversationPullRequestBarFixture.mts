import type { TestContext } from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel, type GitPanelAnswer, type GitPanelRequest } from "./gitPanelMountedFixture.mts"

/** The Activity row as the pane wires it: the shared snapshot above it, one conversation at a time. */
const entry = `
  import { useState } from "react"
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioConversationPullRequestBar } from "@/app/studio/_components/CodevalancheStudioConversationPullRequestBar"
  import { CodevalancheStudioActivitySnapshotProvider, useCodevalancheStudioActivitySnapshot } from "@/app/studio/_components/codevalancheStudioActivitySnapshot"
  import { SonnerToastHost } from "@/app/_components/SonnerToastHost"
  function Activity() {
    const [conversation, setConversation] = useState("first")
    const value = useCodevalancheStudioActivitySnapshot({ workspaceId: "demo", workspaceRoot: "/demo", enabled: true })
    window.reread = () => value.refresh({ force: true })
    window.openConversation = setConversation
    return <CodevalancheStudioActivitySnapshotProvider value={value}>
      <CodevalancheStudioConversationPullRequestBar workspaceId="demo" conversationId={conversation} conversationTitle={conversation} enabled/>
      <SonnerToastHost/>
    </CodevalancheStudioActivitySnapshotProvider>
  }
  createRoot(document.getElementById("root")).render(<Activity/>)
`
export type PullRequestBarEngine = {
  branch: string
  changed: string[]
  ahead?: number
  /** Open pull requests by branch. */
  open: Record<string, number>
  special?: (request: GitPanelRequest) => GitPanelAnswer | undefined | Promise<GitPanelAnswer | undefined>
}

async function answer(engine: PullRequestBarEngine, request: GitPanelRequest): Promise<GitPanelAnswer> {
  const special = await engine.special?.(request)
  if (special) return special
  const { path, query, method, body } = request
  const entries = engine.changed.map(file => ({ path: file, indexStatus: " ", worktreeStatus: "M", renamedFrom: null }))
  if (query.view === "activity") return { body: { ok: true, activity: { generatedAt: "2026-01-01T10:00:00Z", isGitRepo: true, changedFileCount: entries.length } } }
  if (query.view === "activity-git") return { body: { ok: true, state: { initialized: true, repositoryRoot: "/demo", currentBranch: engine.branch, detached: false, defaultBranch: "main",
    upstream: `origin/${engine.branch}`, ahead: engine.ahead ?? 0, behind: 0, staged: 0, unstaged: entries.length, untracked: 0, conflicted: 0, dirty: entries.length > 0, headSha: "a".repeat(40), remotes: ["origin"], branches: [] } } }
  if (query.view === "changes") return { body: { ok: true, changes: { repositoryRoot: "/demo", statusToken: "token", branch: engine.branch, headSha: "a".repeat(40), staged: [], unstaged: entries, untracked: [], diffTotals: null } } }
  if (query.view === "settings") return { body: { ok: true, settings: { effective: { createDraftPullRequests: true, branchPrefix: "", pullRequestMergeMethod: "merge" } } } }
  if (query.view === "template") return { body: { ok: true, template: null, body: "", canGenerate: false } }
  const one = /\/pull-requests\/(\d+)$/u.exec(path)
  if (one && method === "POST") {
    for (const [branch, number] of Object.entries(engine.open)) if (number === Number(one[1])) delete engine.open[branch]
    return { body: { ok: true, localSync: { defaultBranch: "main", synced: true } } }
  }
  if (one) {
    const headRefName = Object.keys(engine.open).find(branch => engine.open[branch] === Number(one[1]))
    return { body: { ok: true, pullRequest: { number: Number(one[1]), title: "Change", url: `https://example.invalid/pull/${one[1]}`, state: "open", draft: false, headSha: "a".repeat(40),
      headRefName, baseRefName: "main", mergeability: "mergeable", reviewDecision: "none", reviewComments: [], checks: { rollup: "none", total: 0, passing: 0, failing: 0, pending: 0, skipped: 0, neutral: 0, checks: [] } } } }
  }
  if (path.endsWith("/pull-requests") && method === "POST") return { status: 201, body: { ok: true, pullRequest: { url: "https://example.invalid/pull/99", template: null } } }
  if (path.endsWith("/pull-requests")) {
    const number = engine.open[query.headRefName!]
    return { body: { ok: true, state: "open", count: number ? 1 : 0, pullRequests: number ? [{ number, headRefName: query.headRefName }] : [] } }
  }
  if (method === "POST" && body?.action === "commit") { engine.changed = []; return { body: { ok: true, commit: { sha: "c".repeat(40) } } } }
  if (method === "POST" && body?.action === "stage") return { body: { ok: true, changes: { statusToken: "staged" } } }
  return { status: 404, body: { ok: false } }
}

export async function preparePullRequestBar(t: TestContext) {
  const script = await bundleGitPanel(entry)
  const browser = await launchGitPanelBrowser(t)
  return async (engine: PullRequestBarEngine) => {
    const mounted = await mountGitPanel(browser, script, request => answer(engine, request))
    const { page } = mounted
    return { ...mounted, merge: page.getByTestId("conversation-pr-merge"), merged: page.getByTestId("conversation-pr-merged"), publish: page.getByTestId("conversation-commit-and-pr-button"),
      reread: () => page.evaluate(() => (globalThis as any).reread()), openConversation: (id: string) => page.evaluate(next => (globalThis as any).openConversation(next), id) }
  }
}
