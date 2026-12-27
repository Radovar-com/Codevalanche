import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

const entry = `
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
  import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
  window.fetch = async (url, init) => {
    const params = new URL(url, location.href).searchParams
    const answer = await window.respond({ view: params.get("view"), body: init?.body ? JSON.parse(init.body) : null })
    return Response.json(answer, { status: answer.ok ? 200 : 409 })
  }
  window.filesChanged = () => dispatchCodevalancheStudioWorkspaceFilesChanged("demo")
  createRoot(document.getElementById("root")).render(<CodevalancheStudioGitChangesPanel workspaceId="demo" showPullRequests={false} />)
`
type Call = { view: string | null; body: Record<string, unknown> | null }

test("the Changes pane keeps up with the project while it is open", async t => {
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

  async function mount(first: string[]) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const calls: Call[] = []
    const state = { files: first, commits: ["first commit"], branch: "main", dirty: false, discard: "", inTheWay: [] as string[] }
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
    await page.exposeFunction("respond", ({ view, body }: Call) => {
      calls.push({ view, body })
      if (body?.action === "checkout_branch") {
        if (body.name === "origin/lost") return { ok: false, result: { ok: false, code: "commits_on_no_branch", message: "raw words of the server" } }
        if (state.inTheWay.length) return { ok: false, result: { ok: false, code: "ignored_files_in_the_way", message: "raw words of the server", files: state.inTheWay } }
        if (state.dirty) return { ok: false, result: { ok: false, code: "dirty_worktree", message: "raw words of the server" } }
        state.branch = String(body.name)
        return { ok: true, result: { ok: true, code: "complete" } }
      }
      if (body?.action === "discard") return { ok: false, code: state.discard, error: "raw words of the server" }
      if (view === "changes") return { ok: true, changes: {
        repositoryRoot: "demo", branch: state.branch, headSha: "a".repeat(40), statusToken: state.files.join() + state.branch, staged: [], untracked: [], diffTotals: null,
        unstaged: state.files.map(path => ({ path, indexStatus: " ", worktreeStatus: "M", renamedFrom: null })),
      } }
      if (view === "history") return { ok: true, history: state.commits.map((subject, index) => ({ sha: String(index).repeat(40), subject, author: "t", createdAt: "2026-01-01T10:00:00Z" })) }
      if (view === "branches") return { ok: true, branches: { remoteBranches: ["HEAD", "main", "far", "lost"].map(name => ({
        refName: "refs/remotes/origin/" + name, shortName: "origin/" + name, subject: "s", upstream: null, committerDateIso: null })), tags: [], worktrees: [], branches: ["main", "second"].map(name => ({
        refName: "refs/heads/" + name, shortName: name, isHead: name === state.branch, subject: "s", upstream: null, committerDateIso: null,
        checkedOutInWorktree: name === state.branch ? "demo" : null })) } }
      return { ok: false }
    })
    await page.goto("http://127.0.0.1/test")
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.getByTestId("git-changes-panel").waitFor()
    return { page, calls, state }
  }

  await t.test("a file an agent just changed appears in the open list", async () => {
    const { page, state } = await mount([])
    await page.getByTestId("git-changes-empty").waitFor()
    state.files = ["made.txt"]
    await page.evaluate(() => (window as any).filesChanged())
    await page.getByTestId("git-change-open-unstaged:made.txt").waitFor()
  })

  await t.test("a ticked file keeps the list it was ticked on, and the newer one follows", async () => {
    const { page, state } = await mount(["mine.txt"])
    const tick = page.getByTestId("git-change-select-unstaged:mine.txt")
    await tick.click()
    state.files = ["mine.txt", "later.txt"]
    await page.clock.install()
    await page.evaluate(() => (window as any).filesChanged())
    await page.clock.runFor(1200)
    assert.equal(await tick.isChecked(), true)
    assert.equal(await page.getByTestId("git-change-open-unstaged:later.txt").count(), 0)
    await tick.click()
    await page.getByTestId("git-change-open-unstaged:later.txt").waitFor()
  })

  await t.test("Refresh reads the open History tab again", async () => {
    const { page, state } = await mount([])
    await page.getByRole("tab", { name: "History" }).click()
    await page.getByText("first commit").waitFor()
    state.commits = ["second commit", "first commit"]
    await page.getByTestId("git-changes-refresh").click()
    await page.getByText("second commit").waitFor()
  })

  await t.test("a branch that is only on the server is in the Branches tab and can be opened", async () => {
    const { page, calls } = await mount([])
    await page.getByRole("tab", { name: "Branches" }).click()
    await page.getByTestId("git-branch-origin/far").waitFor()
    assert.deepEqual(await page.locator('[data-testid^="git-branch-origin/"]').evaluateAll(rows => rows.map(row => row.getAttribute("data-testid"))),
      ["git-branch-origin/far", "git-branch-origin/lost"])
    await page.getByTestId("git-branch-origin/lost").getByRole("button").click()
    await page.getByTestId("git-branch-switch-error").getByText("Create a branch for the latest commits before switching.").waitFor()
    await page.getByTestId("git-branch-origin/far").getByRole("button").click()
    await page.getByTestId("git-branch-switch-error").waitFor({ state: "detached" })
    assert.equal(calls.filter(call => call.body).at(-1)!.body!.name, "origin/far")
  })

  await t.test("a discard that is refused says why in plain words", async () => {
    const { page, state } = await mount(["mine.txt"])
    for (const [code, shown] of [
      ["discard_conflict", "This file has a conflict. Resolve it before discarding changes."],
      ["discard_submodule", "This folder is a separate repository. Discard its changes there."],
    ] as const) {
      state.discard = code
      const tick = page.getByTestId("git-change-select-unstaged:mine.txt")
      if (!await tick.isChecked()) await tick.click()
      await page.getByTestId("git-changes-discard").click()
      await page.getByTestId("git-changes-discard-confirm-yes").click()
      await page.getByText(shown).waitFor()
    }
    await page.getByTestId("git-changes-discard").click()
    state.files = ["mine.txt", "later.txt"]
    await page.getByTestId("git-changes-refresh").dispatchEvent("click")
    await page.getByText("The project changed. Refresh it and try again.").waitFor()
  })

  await t.test("a branch in the Branches tab switches to it, or says why not", async () => {
    const { page, calls, state } = await mount([])
    await page.getByRole("tab", { name: "Branches" }).click()
    const row = (name: string) => page.getByTestId("git-branch-" + name).getByRole("button")
    state.dirty = true
    await row("second").click()
    await page.getByTestId("git-branch-switch-error").getByText("Commit or discard your changes to switch branches.").waitFor()
    state.dirty = false
    state.inTheWay = [".env", "a.log", "b.log", "c.log", "d.log"]
    await row("second").click()
    await page.getByTestId("git-branch-switch-error").getByText("it would replace yours: .env, a.log, b.log +2. Move or rename them, then try again.").waitFor()
    assert.doesNotMatch(await page.getByTestId("git-branch-switch-error").innerText(), /raw words/)
    state.inTheWay = []
    await row("second").click()
    await page.locator('[data-testid="git-branch-second"] [data-is-head="true"]').waitFor()
    assert.equal(await page.getByTestId("git-branch-switch-error").count(), 0)
    assert.deepEqual(calls.filter(call => call.body).at(-1)!.body, {
      surface: "activity_git", action: "checkout_branch", name: "second",
      expectedRepositoryRoot: "demo", expectedBranch: "main", expectedHeadSha: "a".repeat(40),
    })
  })
})
