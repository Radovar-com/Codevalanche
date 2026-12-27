import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { layoutCodevalancheStudioGitChanges } from "../../app/studio/_components/codevalancheStudioGitChangesLayout.ts"

const entry = `
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
  import { publishCodevalancheStudioConversationTouchedFiles } from "@/app/studio/_components/codevalancheStudioConversationTouchedFiles"
  window.posts = []
  window.fetch = async (url, init) => {
    if (init?.body) { window.posts.push(JSON.parse(init.body)); return Response.json({ ok: false, code: "refused" }, { status: 409 }) }
    const view = new URL(url, location.href).searchParams.get("view")
    return view === "changes" ? Response.json({ ok: true, changes: window.changes }) : Response.json({ ok: false }, { status: 404 })
  }
  window.show = (changes, touched) => {
    window.changes = changes
    publishCodevalancheStudioConversationTouchedFiles("demo", "chat", touched)
    createRoot(document.getElementById("root")).render(<CodevalancheStudioGitChangesPanel workspaceId="demo" conversationId="chat" showPullRequests={false} />)
  }
`

test("the Changes list of one conversation", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
    plugins: [{ name: "plain-code-editor", setup(builder) {
      builder.onResolve({ filter: /\/CodevalancheStudioCodeEditor$/ }, args => ({ path: args.path, namespace: "editor" }))
      builder.onLoad({ filter: /.*/, namespace: "editor" }, () => ({ contents: "export default () => null", loader: "tsx" }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())

  type Files = { staged?: string[]; unstaged?: string[]; untracked?: string[] }
  async function mount(files: Files, touched: string[], diffTotals: unknown = null) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
    await page.goto("http://127.0.0.1/test")
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const group = (paths: string[] = [], indexStatus: string, worktreeStatus: string) => paths.map(path => ({ path, indexStatus, worktreeStatus, renamedFrom: null }))
    await page.evaluate(([changes, paths]) => (window as any).show(changes, paths), [{
      repositoryRoot: "/lab/repo", branch: "main", headSha: "a".repeat(40), statusToken: "v1", diffTotals,
      staged: group(files.staged, "M", " "), unstaged: group(files.unstaged, " ", "M"), untracked: group(files.untracked, "?", "?"),
    }, touched] as const)
    await page.locator('[data-testid="git-changes-panel"][data-panel-state="ready"]').waitFor()
    return {
      page,
      tick: (row: string) => page.getByTestId("git-change-select-" + row).click(),
      filter: (scope: "conversation" | "folder") => page.getByTestId("git-changes-scope-" + scope).click(),
      offered: (id: string) => page.getByTestId(id).count(),
      posts: () => page.evaluate(() => (window as any).posts as Record<string, unknown>[]),
      rows: () => page.locator('[data-testid^="git-change-row-"]').evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.testid!.slice("git-change-row-".length))),
    }
  }

  await t.test("a ticked file the filter hides is not staged, unstaged or discarded", async () => {
    const pane = await mount({ staged: ["ready.txt"], unstaged: ["mine.txt", "other.txt"] }, ["mine.txt"])
    await pane.filter("folder")
    await pane.tick("unstaged:other.txt")
    await pane.tick("staged:ready.txt")
    for (const action of ["stage", "unstage", "discard"]) assert.equal(await pane.offered("git-changes-" + action), 1, action)
    await pane.filter("conversation")
    await pane.page.getByTestId("git-change-row-unstaged:other.txt").waitFor({ state: "detached" })
    for (const action of ["stage", "unstage", "discard"]) assert.equal(await pane.offered("git-changes-" + action), 0, action)
    // What is ticked in sight is all that goes.
    await pane.tick("unstaged:mine.txt")
    await pane.page.getByTestId("git-changes-stage").click()
    assert.deepEqual((await pane.posts()).map(post => [post.action, post.paths]), [["stage", ["mine.txt"]]])
  })

  await t.test("a hidden tick never becomes a commit of everything staged", async () => {
    const pane = await mount({ staged: ["ready.txt"], unstaged: ["mine.txt", "other.txt"] }, ["mine.txt"])
    await pane.filter("folder")
    await pane.tick("unstaged:other.txt")
    await pane.page.getByTestId("git-commit-message").fill("only other")
    await pane.filter("conversation")
    await pane.page.getByTestId("git-change-row-unstaged:other.txt").waitFor({ state: "detached" })
    assert.equal(await pane.offered("git-commit-submit"), 0)
    await pane.tick("unstaged:mine.txt")
    assert.match(await pane.page.getByTestId("git-commit-review-summary").innerText(), /mine\.txt/u)
    assert.doesNotMatch(await pane.page.getByTestId("git-commit-review-summary").innerText(), /other\.txt/u)
    await pane.tick("unstaged:mine.txt")
    // Back in the whole folder the tick is in sight again, and so is its commit.
    await pane.filter("folder")
    await pane.page.getByTestId("git-commit-submit").click()
    assert.deepEqual((await pane.posts()).map(post => [post.action, post.paths]), [["commit", ["other.txt"]]])
  })

  await t.test("without a tick the commit still takes the staged files", async () => {
    const pane = await mount({ staged: ["ready.txt"], unstaged: ["mine.txt"] }, ["mine.txt"])
    await pane.page.getByTestId("git-commit-message").fill("the staged one")
    await pane.page.getByTestId("git-commit-submit").click()
    const [post] = await pane.posts()
    assert.deepEqual([post!.action, "paths" in post!], ["commit", false])
  })

  await t.test("only the file the conversation named is its own, not another of the same name", async () => {
    const pane = await mount({ unstaged: ["README.md", "apps/shop/README.md", "other.txt"] }, ["README.md"])
    assert.deepEqual(await pane.rows(), ["unstaged:README.md"])
    assert.equal(await pane.page.getByTestId("git-changes-summary").innerText(), "3 files", "unknown line counts are not zeroes")
  })

  await t.test("known line counts are shown", async () => {
    const totals = (linesAdded: number, linesDeleted: number) => ({ files: [], filesChanged: 1, linesAdded, linesDeleted, binaryFiles: 0, renamedFiles: 0 })
    const pane = await mount({ unstaged: ["README.md"] }, ["README.md"], { staged: totals(0, 0), unstaged: totals(4, 1) })
    assert.equal(await pane.page.getByTestId("git-changes-summary").innerText(), "Files: 1 \u00b7 +4 \u22121")
    const fresh = await mount({ untracked: ["new.txt"] }, ["new.txt"], { staged: totals(0, 0), unstaged: totals(0, 0) })
    assert.equal(await fresh.page.getByTestId("git-changes-summary").innerText(), "1 file", "Git counts no lines of a new file")
  })
})

test("which rows a conversation's paths name", () => {
  const touched = (path: string, named: string[], root = "/lab/repo", renamedFrom: string | null = null) =>
    layoutCodevalancheStudioGitChanges([{ path, renamedFrom, group: "unstaged" } as never], { scope: "conversation", touched: named, repositoryRoot: root }).length > 0
  assert.equal(touched("apps/shop/README.md", ["README.md"]), false)
  assert.equal(touched("README.md", ["apps/shop/README.md"]), false)
  assert.equal(touched("apps/shop/README.md", ["./apps/shop/README.md"]), true)
  // A full path counts inside the folder shown, and is not guessed at outside it.
  assert.equal(touched("src/a.ts", ["/lab/repo/src/a.ts"]), true)
  assert.equal(touched("src/a.ts", ["/lab/other/src/a.ts"]), false)
  assert.equal(touched("Src/a.ts", ["c:\\Lab\\repo\\src\\a.ts"], "C:/lab/Repo"), true)
  assert.equal(touched("Src/a.ts", ["src/a.ts"]), false, "two files where the system tells them apart")
  // An older agent copy lies inside the project.
  assert.equal(touched("src/a.ts", [".creator-worktrees/one/src/a.ts"], "/lab/repo/.creator-worktrees/one"), true)
  assert.equal(touched("src/a.ts", [".creator-worktrees/two/src/a.ts"], "/lab/repo/.creator-worktrees/one"), false)
  // Renamed since the turn that wrote it.
  assert.equal(touched("new.ts", ["old.ts"], "/lab/repo", "old.ts"), true)
  // A repository inside the project is one row of Git's list.
  assert.equal(touched("web/", ["web/src/a.ts"]), true)
  assert.equal(touched("web", ["web/src/a.ts"]), true)
  assert.equal(touched("web", ["website/a.ts"]), false)
})
