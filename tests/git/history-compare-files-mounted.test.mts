import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, gate, launchGitPanelBrowser, mountGitPanel, type GitPanelAnswer, type GitPanelRequest } from "../_helpers/gitPanelMountedFixture.mts"

const entry = (name: string, file: string) => `
  import { createRoot } from "react-dom/client"
  import { ${name} } from "@/app/studio/_components/${file}"
  createRoot(document.getElementById("root")).render(<${name} workspaceId="demo"/>)
`
const sha = "a".repeat(40)
const branch = (shortName: string, isHead: boolean) => ({ refName: `refs/heads/${shortName}`, shortName, objectName: sha, objectType: "commit", upstream: null, isHead, committerDateIso: null, subject: "" })
const files = { files: ["one.txt", "two.txt"].map(path => ({ path, originPath: null, added: 1, deleted: 1, binary: false })), filesChanged: 2, linesAdded: 2, linesDeleted: 2 }

/** The `view=` answers of codevalanche-projects/src/git.rs for one commit and one compared branch. */
function answer({ query }: GitPanelRequest): GitPanelAnswer {
  switch (query.view) {
    case "history": return { body: { ok: true, history: Array.from({ length: 3 }, (_, index) => ({ sha: (index + 10).toString(16).padStart(40, "a"), createdAt: "2026-01-01T00:00:00Z", author: "Dev", subject: `Commit ${index}` })) } }
    case "commit-files": return { body: { ok: true, commit: { sha, ...files } } }
    case "branches": return { body: { ok: true, branches: { repositoryRoot: "/demo", branches: [branch("feature", true), branch("main", false)], remoteBranches: [], tags: [], worktrees: [] } } }
    case "branch-compare": return { body: { ok: true, compare: { base: "main", mergeBase: sha, ...files } } }
    case "commit-diff": case "branch-diff": return { body: { ok: true, diff: { patch: `@@ -1 +1 @@\n-old\n+content of ${query.path}\n`, binary: false } } }
    default: return { status: 404, body: { ok: false } }
  }
}

test("files opened from History and Compare", async t => {
  const browser = await launchGitPanelBrowser(t)
  for (const [tab, name, file] of [["History", "CodevalancheStudioGitHistory", "CodevalancheStudioGitHistory"], ["Compare", "CodevalancheStudioGitBranchCompare", "CodevalancheStudioGitBranchCompare"]] as const) {
    const script = await bundleGitPanel(entry(name, file))
    const mount = async (respond: (request: GitPanelRequest) => Promise<GitPanelAnswer | undefined>) => {
      const mounted = await mountGitPanel(browser, script, async request => await respond(request) ?? answer(request))
      if (tab === "History") await mounted.page.getByText("Commit 0").click()
      return { ...mounted, row: (path: string) => mounted.page.locator(`[data-path="${path}"]`) }
    }

    await t.test(`${tab}: a slow first file does not replace the one opened after it`, async () => {
      const slow = gate()
      const { page, row, calls } = await mount(async request => { if (request.query.path === "one.txt") await slow.opened; return undefined })
      await row("one.txt").click()
      await page.waitForFunction(() => document.querySelector('[data-path="one.txt"]')?.getAttribute("aria-pressed") === "true")
      while (!calls.some(call => call.query.path === "one.txt")) await page.evaluate(() => new Promise(requestAnimationFrame))
      await row("two.txt").click()
      await page.getByText("content of two.txt").first().waitFor()
      slow.open()
      for (let frame = 0; frame < 20; frame++) await page.evaluate(() => new Promise(requestAnimationFrame))
      assert.equal(await page.getByText("content of two.txt").count() > 0, true)
      assert.equal(await page.getByText("content of one.txt").count(), 0)
      assert.equal(await row("two.txt").getAttribute("aria-pressed"), "true")
      await page.close()
    })

    await t.test(`${tab}: one file that cannot be read leaves the list and can be tried again`, async () => {
      let fail = true
      const { page, row } = await mount(async request => fail && request.query.path === "one.txt" ? { status: 500, body: { ok: false, code: "git_failed", error: "git timed out" } } : undefined)
      await row("one.txt").click()
      const retry = page.getByRole("button", { name: "Retry" })
      await retry.waitFor()
      assert.equal(await row("two.txt").count(), 1, "the other files stay")
      await row("two.txt").click()
      await page.getByText("content of two.txt").first().waitFor()
      assert.equal(await retry.count(), 0)
      await row("one.txt").click()
      fail = false
      await retry.click()
      await page.getByText("content of one.txt").first().waitFor()
      await page.close()
    })
  }
})
