import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

test("Compare can be tried again after the branches could not be read", async t => {
  const script = await bundleGitPanel(`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitBranchCompare } from "@/app/studio/_components/CodevalancheStudioGitBranchCompare"
    createRoot(document.getElementById("root")).render(<CodevalancheStudioGitBranchCompare workspaceId="demo"/>)
  `)
  let fail = true
  const sha = "a".repeat(40)
  const { page } = await mountGitPanel(await launchGitPanelBrowser(t), script, ({ query }) => query.view === "branches"
    ? fail ? { status: 500, body: { ok: false, code: "git_failed", error: "git timed out" } }
      : { body: { ok: true, branches: { repositoryRoot: "/demo", branches: [{ refName: "refs/heads/main", shortName: "main", objectName: sha, objectType: "commit", upstream: null, isHead: false, committerDateIso: null, subject: "" }], remoteBranches: [], tags: [], worktrees: [] } } }
    : { body: { ok: true, compare: { base: "main", mergeBase: sha, files: [], filesChanged: 0, linesAdded: 0, linesDeleted: 0 } } })
  const retry = page.getByRole("button", { name: "Retry" })
  await retry.waitFor()
  fail = false
  await retry.click()
  await page.getByTestId("git-compare-empty").waitFor()
})
