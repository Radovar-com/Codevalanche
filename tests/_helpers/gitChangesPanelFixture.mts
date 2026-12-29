import type { TestContext } from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel, type GitPanelAnswer, type GitPanelRequest } from "./gitPanelMountedFixture.mts"

const entry = `
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
  createRoot(document.getElementById("root")).render(<CodevalancheStudioGitChangesPanel workspaceId="demo"/>)
`
export const changesEntry = (path: string, worktreeStatus = "M") => ({ path, indexStatus: " ", worktreeStatus, renamedFrom: null })

/** A whole `GitStatus` reply: the reader refuses one with a member missing. */
export const changesStatus = (fields: object = {}) => ({
  repositoryRoot: "/demo", trackedAppStateWarning: null, headSha: "a".repeat(40), branch: "main", detached: false, upstream: null, ahead: null, behind: null,
  staged: [], unstaged: [], untracked: [], statusToken: "token", diffTotals: null, ...fields,
})

/** Shapes of codevalanche-projects/src/git.rs: `read_status`, the `view=` reads and the mutations of one repository. */
export function changesAnswer(request: GitPanelRequest): GitPanelAnswer {
  const { query, path, method } = request
  const totals = { linesAdded: 1, linesDeleted: 1, filesChanged: 0, binaryFiles: 0, renamedFiles: 0, files: [] }
  if (method === "PUT") return { body: { ok: true } }
  if (path.endsWith("/files")) return { body: { ok: true, path: query.path, content: "new\n" } }
  if (path.endsWith("/pull-requests")) return { body: { ok: true, state: "open", count: 0, pullRequests: [] } }
  if (query.view === "changes") return { body: { ok: true, changes: changesStatus({
    unstaged: [changesEntry("one.txt"), changesEntry("two.txt")], diffTotals: { staged: { ...totals, linesAdded: 0, linesDeleted: 0 }, unstaged: totals } }) } }
  if (query.view === "diff") return { body: { ok: true, diff: { whitespace: { ignoreWhitespace: false, persistedDefault: false, source: "default" },
    whitespaceControl: { label: "Ignore whitespace", pressed: false, nextOverrideParam: "1", overrideNotice: null }, binary: false,
    patch: "@@ -1 +1 @@\n-old\n+new\n", hunks: [{ index: 0, header: "@@ -1 +1 @@", added: 1, deleted: 1 }] } } }
  if (query.view === "branches") return { body: { ok: true, branches: { repositoryRoot: "/demo", branches: [], remoteBranches: [], tags: [], worktrees: [] } } }
  if (query.view === "history") return { body: { ok: true, history: [] } }
  return { status: 404, body: { ok: false } }
}

/** The real Changes panel; `respond` may answer a request itself or leave it to `changesAnswer`. */
export async function prepareChangesPanel(t: TestContext) {
  const script = await bundleGitPanel(entry)
  const browser = await launchGitPanelBrowser(t)
  return async (respond: (request: GitPanelRequest) => GitPanelAnswer | undefined | Promise<GitPanelAnswer | undefined> = () => undefined) => {
    const mounted = await mountGitPanel(browser, script, async request => await respond(request) ?? changesAnswer(request))
    const { page } = mounted
    return { ...mounted, open: (file: string) => page.getByTestId(`git-change-open-unstaged:${file}`), editor: page.getByTestId("code"),
      refresh: page.getByTestId("git-changes-refresh"), error: page.getByTestId("git-changes-error") }
  }
}
