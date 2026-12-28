import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import { build } from "esbuild"

/**
 * What a person typed in the Changes pane, and what its file list does when the
 * project's files change beside it. The real panel, badge and pull request view
 * are mounted; only the network, the router and the code editor are replaced.
 */
const entry = `
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { setCodevalancheStudioAgentCopyScope } from "@/app/studio/_components/codevalancheStudioAgentCopyScope"
  import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
  import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
  import { useCodevalancheStudioChangedFileCount } from "@/app/studio/_components/useCodevalancheStudioChangedFileCount"

  window.fetch = async (url, init) => {
    const target = new URL(url, location.href)
    const { status, body } = await window.respond({ path: target.pathname, filePath: target.searchParams.get("path"), view: target.searchParams.get("view"),
      method: init?.method ?? "GET", body: init?.body && JSON.parse(init.body) })
    return Response.json(body, { status })
  }
  function Studio({ workspace, chat, open }) {
    const count = useCodevalancheStudioChangedFileCount({ workspaceId: workspace })
    return <>
      <output>{count ?? "none"}</output>
      {open ? <CodevalancheStudioGitChangesPanel workspaceId={workspace} conversationId={chat} /> : null}
    </>
  }
  const root = createRoot(document.getElementById("root"))
  let shown = { workspace: "demo", chat: "one", open: true }
  window.show = next => {
    shown = { ...shown, ...next }
    setCodevalancheStudioAgentCopyScope(shown.workspace, shown.chat)
    flushSync(() => root.render(<Studio {...shown} />))
  }
  window.filesChanged = () => dispatchCodevalancheStudioWorkspaceFilesChanged("demo")
  window.show({})
`

type Call = { path: string; filePath: string | null; view: string | null; method: string; body?: Record<string, any> }
type Shown = { workspace?: string; chat?: string; open?: boolean }

const PULL = { number: 17, title: "Existing work", state: "open", url: "https://github.com/demo/demo/pull/17", draft: false,
  authorLogin: "person", headRefName: "feature", baseRefName: "main", headSha: "a".repeat(40), baseSha: "b".repeat(40),
  createdAtIso: "2026-01-01T00:00:00Z", updatedAtIso: "2026-01-01T00:00:00Z", labels: [], body: "", commitCount: 1,
  additions: 1, deletions: 1, changedFiles: 1, mergeability: "mergeable", reviewDecision: "none", reviewComments: [],
  checks: { rollup: "none", total: 0, failing: 0, pending: 0, passing: 0, skipped: 0, neutral: 0, checks: [] } }

/** A repository with `count` edited files; its status token moves with them, as the real one does. */
function repository() {
  const state = { count: 2, staged: false, calls: [] as Call[], hold: null as Promise<void> | null, holdRead: null as Promise<void> | null,
    refuse: false, head: PULL.headSha, holdFiles: null as Promise<void> | null, files: [] as string[] }
  const change = (path: string) => ({ path, indexStatus: " ", worktreeStatus: "M", renamedFrom: null })
  const changes = () => ({ repositoryRoot: "root", agentCopyReadOnly: false, statusToken: "token-" + state.count, branch: "feature",
    headSha: "a".repeat(40), staged: state.staged ? [change("ready.txt")] : [], untracked: [], diffTotals: null,
    unstaged: Array.from({ length: state.count }, (_, index) => change(`file-${index + 1}.txt`)) })
  const ok = (body: object) => ({ status: 200, body: { ok: true, ...body } })
  let pending = 0
  async function respond(call: Call) {
    state.calls.push(call)
    pending++
    return answer(call).finally(() => { pending-- })
  }
  /** A request a test holds back is not one the page still waits to settle. */
  async function held(until: Promise<void> | null) {
    pending--
    await until
    pending++
  }
  async function answer(call: Call) {
    const { path, view, body } = call
    if (call.method === "POST") {
      await held(state.hold)
      if (state.refuse) return { status: 500, body: { ok: false, code: "refused" } }
      if (path.endsWith("/pull-requests")) return ok({ pullRequest: { url: PULL.url } })
      if (path.endsWith("/pull-requests/17")) return ok({})
      if (body?.statusToken !== changes().statusToken) return { status: 409, body: { ok: false, code: "status_stale", error: "target changed" } }
      const status = changes()
      if (body?.action !== "commit") return ok({ changes: status })
      const sha = "c".repeat(40)
      return ok({ changes: { ...status, headSha: sha },
        commit: { sha, message: body.message, committedPaths: body.paths ?? status.staged.map(row => row.path) } })
    }
    if (path.includes("/pull-requests/") && path.endsWith("/files")) await held(state.holdFiles)
    if (path.endsWith("/files")) return path.includes("/pull-requests/") ? ok({ statistics: { repository: "demo/demo", baseSha: PULL.baseSha, headSha: state.head,
      sourceTotals: { added: state.files.length, deleted: 0 }, expectedFiles: state.files.length, completeness: "complete", partialReason: null,
      files: state.files.map(path => ({ path, originPath: null, added: 1, deleted: 0 })) } }) : ok({ path: call.filePath, content: "edited\n" })
    if (path.endsWith("/watch")) return ok({ watch: null })
    if (path.endsWith("/pull-requests/17")) return ok({ pullRequest: { ...PULL, headSha: state.head } })
    if (view === "template") return ok({ body: "## Template", canGenerate: false })
    if (path.endsWith("/pull-requests")) return ok({ pullRequests: [PULL] })
    if (view === "changes") {
      await held(state.holdRead)
      return ok({ changes: changes() })
    }
    if (view === "changes-count") return ok({ changedFileCount: state.count })
    if (view === "activity-git") return ok({ state: { currentBranch: "feature", defaultBranch: "main" } })
    if (view === "settings") return ok({ settings: { effective: { createDraftPullRequests: false, pullRequestMergeMethod: "merge" } } })
    if (view === "diff") return ok({ diff: {
      whitespace: { ignoreWhitespace: false, persistedDefault: false, source: "default" },
      whitespaceControl: { label: "", pressed: false, nextOverrideParam: "1", overrideNotice: null },
      patch: "@@ -1 +1 @@\n-old\n+edited\n", hunks: [{ index: 0, header: "@@ -1 +1 @@", added: 1, deleted: 1 }] } })
    return { status: 404, body: { ok: false } }
  }
  return { state, respond, pending: () => pending, writes: () => state.calls.filter(call => call.method !== "GET") }
}

const show = (page: Page, next: Shown) => page.evaluate(value => (window as any).show(value), next)
const tab = (page: Page, name: "Changes" | "Branches") => page.getByTestId("git-changes-tabs").getByText(name, { exact: true }).click()
const row = (page: Page, index: number) => page.getByTestId(`git-change-select-unstaged:file-${index}.txt`)
const rows = (page: Page) => page.locator('[data-testid^="git-change-row-"]').count()
const paint = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

/** The page's own timers get their turn, and every request they lead to is answered and painted. */
async function settle(page: Page, repo: ReturnType<typeof repository>) {
  let seen: number
  do {
    seen = repo.state.calls.length
    await page.clock.runFor(600)
    await paint(page)
  } while (repo.pending() > 0 || repo.state.calls.length !== seen)
}

const commitMessage = (page: Page) => page.getByTestId("git-commit-message")
/** The message field shows once a file is ticked. */
async function openCommit(page: Page) {
  if (!await row(page, 1).isChecked()) await row(page, 1).check()
  await commitMessage(page).waitFor()
}

const form = (page: Page) => page.getByTestId("git-pull-request-create")
const title = (page: Page) => form(page).locator("input[required]").first()
const description = (page: Page) => form(page).locator("textarea")
/** Shows the form as a person would, and waits until its own prefill has finished. */
async function openForm(page: Page) {
  await page.getByTestId("git-pull-requests").waitFor()
  await paint(page)
  if (!await form(page).count()) await page.getByTestId("git-pull-request-create-open").click()
  await page.waitForFunction(() => !!document.querySelector<HTMLTextAreaElement>('[data-testid="git-pull-request-create"] textarea')?.value)
  await page.waitForLoadState("networkidle")
  await paint(page)
}
const written = async (page: Page) => ({ title: await title(page).inputValue(), body: await description(page).inputValue() })
const TYPED = { title: "My own title", body: "My own description" }
async function typeForm(page: Page) {
  await tab(page, "Branches")
  await openForm(page)
  await title(page).fill(TYPED.title)
  await description(page).fill(TYPED.body)
}

const review = (page: Page) => page.getByTestId("git-pull-request-review-text")
const comment = (page: Page) => page.getByTestId("git-pull-request-line-comment-text")
async function openPull(page: Page) {
  await page.getByTestId("git-pull-requests").waitFor()
  await paint(page)
  if (!await review(page).count()) await page.getByTestId("git-pull-request-17").getByRole("button").click()
  await review(page).waitFor()
}
async function openComment(page: Page) {
  if (!await comment(page).count()) await page.getByTestId("git-pull-request-line-comment-open").click()
  await comment(page).waitFor()
}

test("The Changes pane keeps typed text and leaves the person's place alone", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
    plugins: [{ name: "outside-the-pane", setup(builder) {
      builder.onResolve({ filter: /\/CodevalancheStudioCodeEditor$/ }, args => ({ path: args.path, namespace: "editor" }))
      builder.onLoad({ filter: /.*/, namespace: "editor" }, () => ({
        contents: 'export default ({value,onChange}) => <textarea id="code" value={value} onChange={e=>onChange(e.target.value)}/>',
        resolveDir: process.cwd(), loader: "tsx",
      }))
      builder.onResolve({ filter: /^next\/navigation$/ }, args => ({ path: args.path, namespace: "router" }))
      builder.onLoad({ filter: /.*/, namespace: "router" }, () => ({ contents: "export const useRouter = () => ({ push() {} })" }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())

  function check(name: string, run: (page: Page, repo: ReturnType<typeof repository>) => Promise<void>, expectedErrors: string[] = []) {
    return t.test(name, async () => {
      const page = await browser.newPage()
      try {
        page.setDefaultTimeout(8000)
        await page.clock.install()
        const repo = repository()
        const errors: string[] = []
        page.on("pageerror", error => errors.push(error.message))
        await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
          ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
        await page.exposeFunction("respond", repo.respond)
        await page.goto("http://127.0.0.1/test")
        await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
        await row(page, 2).waitFor()
        await page.locator("output").getByText("2", { exact: true }).waitFor()
        await run(page, repo)
        assert.deepEqual(errors.filter(error => !expectedErrors.includes(error)), [])
      } finally {
        await page.close()
      }
    })
  }

  /** Three more files appear; the badge has read them, and a re-read of the list had its turn too. */
  async function filesAppear(page: Page, repo: ReturnType<typeof repository>) {
    repo.state.count = 5
    await page.evaluate(() => (window as any).filesChanged())
    await page.locator("output").getByText("5", { exact: true }).waitFor()
    await settle(page, repo)
  }

  // Text that should still be there.

  await check("a pull request's title and description survive a look at the Changes tab", async page => {
    await typeForm(page)
    await tab(page, "Changes")
    await row(page, 1).waitFor()
    assert.equal(await page.getByTestId("git-pull-requests").count(), 0, "its watch clock does not run behind the Changes tab")
    await tab(page, "Branches")
    await openForm(page)
    assert.deepEqual(await written(page), TYPED)
  })

  await check("a pull request's title and description survive closing the pane and visiting another chat", async page => {
    await typeForm(page)
    const kept: Record<string, unknown> = {}
    for (const [name, away, back] of [["closed", { open: false }, { open: true }], ["other chat", { chat: "two" }, { chat: "one" }]] as const) {
      await show(page, away)
      await show(page, back)
      await tab(page, "Branches")
      await openForm(page)
      kept[name] = await written(page)
      await title(page).fill(TYPED.title)
      await description(page).fill(TYPED.body)
    }
    assert.deepEqual(kept, { closed: TYPED, "other chat": TYPED })
  })

  await check("the target branch and the draft choice come back with the text", async (page, repo) => {
    await typeForm(page)
    const base = form(page).locator("input:not([type=checkbox]):not([required])")
    const draft = page.getByTestId("git-pull-request-draft")
    await base.fill("release")
    await draft.check()
    await tab(page, "Changes")
    await tab(page, "Branches")
    await openForm(page)
    assert.deepEqual({ base: await base.inputValue(), draft: await draft.isChecked() }, { base: "release", draft: true })
    await form(page).locator('button[type="submit"]').click()
    await page.getByTestId("git-pull-request-created").waitFor()
    assert.deepEqual(repo.writes().map(call => call.body), [{ ...TYPED, base: "release", draft: true }])
  })

  await check("a commit message survives closing the pane, another chat and another project", async page => {
    const kept: Record<string, string> = {}
    for (const [name, away, back] of [["closed", { open: false }, { open: true }], ["other chat", { chat: "two" }, { chat: "one" }],
      ["other project", { workspace: "other" }, { workspace: "demo" }]] as const) {
      await openCommit(page)
      await commitMessage(page).fill("My own message")
      await show(page, away)
      await show(page, back)
      await openCommit(page)
      kept[name] = await commitMessage(page).inputValue()
    }
    assert.deepEqual(kept, { closed: "My own message", "other chat": "My own message", "other project": "My own message" })
  })

  await check("a review's text survives a look at the Changes tab", async page => {
    await tab(page, "Branches")
    await openPull(page)
    await review(page).fill("My own review")
    await tab(page, "Changes")
    await tab(page, "Branches")
    await openPull(page)
    assert.equal(await review(page).inputValue(), "My own review")
  })

  await check("a line comment survives a look at the Changes tab", async page => {
    await tab(page, "Branches")
    await openPull(page)
    await openComment(page)
    await comment(page).fill("My own comment")
    await tab(page, "Changes")
    await tab(page, "Branches")
    await openPull(page)
    await openComment(page)
    assert.equal(await comment(page).inputValue(), "My own comment")
  })

  // Text that already stays.

  await check("Cancel keeps the pull request text and the tabs keep the commit message", async page => {
    await openCommit(page)
    await commitMessage(page).fill("My own message")
    await typeForm(page)
    await page.getByTestId("git-pull-request-close-form").click()
    await openForm(page)
    assert.deepEqual(await written(page), TYPED)
    await tab(page, "Changes")
    assert.equal(await commitMessage(page).inputValue(), "My own message")
  })

  // The file list.

  await check("an untouched list follows changed files by itself", async (page, repo) => {
    await filesAppear(page, repo)
    await row(page, 5).waitFor()
    assert.equal(await rows(page), 5)
  })

  await check("Stage from an outdated list is refused, says why, and leaves the current list unticked", async (page, repo) => {
    await row(page, 1).check()
    await filesAppear(page, repo)
    await page.getByTestId("git-changes-stage").click()
    await page.getByText("The project changed. Refresh it and try again.", { exact: true }).waitFor()
    assert.deepEqual(repo.writes().map(call => call.body), [
      { action: "stage", paths: ["file-1.txt"], statusToken: "token-2", expectedRepositoryRoot: "root" },
    ])
    assert.deepEqual({ rows: await rows(page), ticked: await row(page, 1).isChecked() }, { rows: 5, ticked: false })
  })

  // What no repair may break.

  await check("changed files leave a tick, an open diff and a message being written alone", async (page, repo) => {
    await openCommit(page)
    await commitMessage(page).fill("My own message")
    await page.getByTestId("git-change-open-unstaged:file-2.txt").click()
    await page.getByTestId("git-changes-hunk-0").waitFor()
    await filesAppear(page, repo)
    assert.deepEqual({ ticked: await row(page, 1).isChecked(), diff: await page.getByTestId("git-changes-hunk-0").count(),
      message: await commitMessage(page).inputValue() }, { ticked: true, diff: 1, message: "My own message" })
  })

  await check("changed files leave an open diff alone when nothing is ticked", async (page, repo) => {
    await page.getByTestId("git-change-open-unstaged:file-2.txt").click()
    await page.getByTestId("git-changes-hunk-0").waitFor()
    await filesAppear(page, repo)
    assert.equal(await page.getByTestId("git-changes-hunk-0").count(), 1)
  })

  await check("changed files leave text being edited alone", async (page, repo) => {
    await page.getByTestId("git-change-open-unstaged:file-1.txt").click()
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await page.locator("#code").fill("Half a thought")
    await filesAppear(page, repo)
    assert.equal(await page.locator("#code").inputValue(), "Half a thought")
    assert.equal(await page.getByTestId("git-changes-hunk-0").count(), 1)
  })

  await check("changed files leave a discard question open, and its answer still names the reviewed version", async (page, repo) => {
    await row(page, 1).check()
    await page.getByTestId("git-changes-discard").click()
    const confirm = page.getByTestId("git-changes-discard-confirm-yes")
    await confirm.waitFor()
    await filesAppear(page, repo)
    assert.equal(await page.getByTestId("git-changes-error").count(), 0)
    await confirm.click()
    await page.getByText("The project changed. Refresh it and try again.", { exact: true }).waitFor()
    assert.deepEqual(repo.writes().map(call => call.body?.statusToken), ["token-2"])
  })

  await check("a tick made while the list is being read again stays", async (page, repo) => {
    let release = () => {}
    repo.state.holdRead = new Promise<void>(resolve => { release = resolve })
    await filesAppear(page, repo)
    await row(page, 1).check()
    release()
    await settle(page, repo)
    assert.equal(await row(page, 1).isChecked(), true)
  })

  await check("a commit being written for staged files still names the version on screen", async (page, repo) => {
    repo.state.staged = true
    await page.getByTestId("git-changes-refresh").click()
    await commitMessage(page).fill("My own message")
    await filesAppear(page, repo)
    await page.getByTestId("git-commit-submit").click()
    await page.getByText("The project changed. Refresh it and try again.", { exact: true }).waitFor()
    assert.deepEqual(repo.writes().map(call => call.body?.statusToken), ["token-2"])
    assert.equal(await commitMessage(page).inputValue(), "My own message")
  })

  await check("another project and another agent copy never see the text", async page => {
    await openCommit(page)
    await commitMessage(page).fill("My own message")
    await typeForm(page)
    for (const elsewhere of [{ workspace: "demo", chat: "two" }, { workspace: "other", chat: "one" }]) {
      await show(page, elsewhere)
      await openCommit(page)
      assert.equal(await commitMessage(page).inputValue(), "")
      await tab(page, "Branches")
      await openForm(page)
      const seen = await written(page)
      assert.notEqual(seen.title, TYPED.title)
      assert.equal(seen.body, "## Template")
    }
  })

  await check("typed text stays out of browser storage", async page => {
    await openCommit(page)
    await commitMessage(page).fill("My own message")
    await typeForm(page)
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]))
    assert.doesNotMatch(stored, /My own/)
  })

  await check("a refused commit keeps its message, even with the pane closed meanwhile", async (page, repo) => {
    let release = () => {}
    await openCommit(page)
    await commitMessage(page).fill("My own message")
    repo.state.count = 5
    await page.getByTestId("git-commit-submit").click()
    await page.getByText("The project changed. Refresh it and try again.", { exact: true }).waitFor()
    await openCommit(page)
    assert.equal(await commitMessage(page).inputValue(), "My own message")
    repo.state.hold = new Promise<void>(resolve => { release = resolve })
    await page.getByTestId("git-commit-submit").click()
    repo.state.count = 6
    await show(page, { open: false })
    release()
    await show(page, { open: true })
    await openCommit(page)
    await paint(page)
    assert.equal(await commitMessage(page).inputValue(), "My own message")
  })

  await check("a message written after coming back outlives the previous commit's answer", async (page, repo) => {
    let release = () => {}
    repo.state.hold = new Promise<void>(resolve => { release = resolve })
    await openCommit(page)
    await commitMessage(page).fill("First message")
    await page.getByTestId("git-commit-submit").click()
    await show(page, { open: false })
    await show(page, { open: true })
    await openCommit(page)
    await commitMessage(page).fill("Second message")
    release()
    await settle(page, repo)
    assert.equal(await commitMessage(page).inputValue(), "Second message")
  })

  // One send at a time, and only what was sent is forgotten.

  const lineSend = (page: Page) => page.getByTestId("git-pull-request-line-comment-send")
  const forms = {
    review: {
      open: async (page: Page) => { await tab(page, "Branches"); await openPull(page) },
      fill: (page: Page) => review(page).fill("My own review"),
      field: review, text: "My own review", submit: (page: Page) => page.getByTestId("git-pull-request-review-comment"),
    },
    "line comment": {
      open: async (page: Page) => { await tab(page, "Branches"); await openPull(page); await openComment(page) },
      fill: async (page: Page) => {
        await page.getByTestId("git-pull-request-line-comment-path").fill("file-1.txt")
        await page.getByTestId("git-pull-request-line-comment-line").fill("3")
        await comment(page).fill("My own comment")
      },
      field: comment, text: "My own comment", submit: lineSend,
    },
    commit: {
      open: openCommit, fill: (page: Page) => commitMessage(page).fill("My own message"),
      field: commitMessage, text: "My own message", submit: (page: Page) => page.getByTestId("git-commit-submit"),
    },
    "pull request": {
      open: async (page: Page) => { await tab(page, "Branches"); await openForm(page) },
      fill: async (page: Page) => { await title(page).fill(TYPED.title); await description(page).fill(TYPED.body) },
      field: description, text: TYPED.body, submit: (page: Page) => form(page).locator('button[type="submit"]'),
    },
  }
  const holdAnswer = (repo: ReturnType<typeof repository>) => {
    let release = () => {}
    repo.state.hold = new Promise<void>(resolve => { release = resolve })
    return () => release()
  }
  for (const [name, form] of Object.entries(forms)) {
    for (const refused of [false, true]) {
      await check(`a ${name} on its way cannot be sent again after coming back${refused ? "; refused, it can" : ""}`, async (page, repo) => {
        await form.open(page)
        await form.fill(page)
        const release = holdAnswer(repo)
        repo.state.refuse = refused
        await form.submit(page).click()
        await show(page, { open: false })
        await show(page, { open: true })
        await row(page, 1).waitFor()
        await form.open(page)
        await form.fill(page)
        const offered = await form.submit(page).count()
        if (offered) await form.submit(page).click()
        release()
        await settle(page, repo)
        assert.deepEqual({ offered, sent: repo.writes().length }, { offered: 0, sent: 1 })
        if (!refused) return
        assert.equal(await form.field(page).inputValue(), form.text)
        repo.state.refuse = false
        await form.submit(page).click()
        await settle(page, repo)
        assert.equal(repo.writes().length, 2)
      }, refused ? [] : ["Codevalanche could not read that pull request."])
    }

    await check(`words added to a ${name} on its way stay after the answer`, async (page, repo) => {
      await form.open(page)
      await form.fill(page)
      const release = holdAnswer(repo)
      await form.submit(page).click()
      await form.field(page).fill(form.text + " and more")
      release()
      await settle(page, repo)
      await form.open(page)
      assert.equal(await form.field(page).inputValue(), form.text + " and more")
      if (name === "pull request") assert.equal(await title(page).inputValue(), "Update file-1.txt and file-2.txt", "the title that was sent is gone")
    })
  }

  await check("a form reopened while its pull request is being created fills itself again", async (page, repo) => {
    await typeForm(page)
    const release = holdAnswer(repo)
    await form(page).locator('button[type="submit"]').click()
    await show(page, { open: false })
    await show(page, { open: true })
    await tab(page, "Branches")
    await openForm(page)
    release()
    await settle(page, repo)
    await openForm(page)
    assert.deepEqual(await written(page), { title: "Update file-1.txt and file-2.txt", body: "## Template" })
  })

  await check("a line comment comes back on its own file and line, or on no file", async (page, repo) => {
    repo.state.files = ["file-1.txt", "file-2.txt"]
    const file = page.getByTestId("git-pull-request-line-comment-file")
    const line = page.getByTestId("git-pull-request-line-comment-line")
    await tab(page, "Branches")
    await openPull(page)
    await openComment(page)
    await file.click()
    await page.getByRole("option", { name: "file-2.txt" }).click()
    await line.fill("7")
    await comment(page).fill("My own comment")
    const back = async () => {
      await tab(page, "Changes")
      await tab(page, "Branches")
      await openPull(page)
      await openComment(page)
      await file.waitFor()
      return { file: (await file.innerText()).trim(), line: await line.inputValue(), text: await comment(page).inputValue(), send: await lineSend(page).count() }
    }
    assert.deepEqual(await back(), { file: "file-2.txt", line: "7", text: "My own comment", send: 1 })
    repo.state.files = ["file-1.txt", "file-3.txt"]
    assert.deepEqual(await back(), { file: "", line: "7", text: "My own comment", send: 0 })
  })

  await check("a line comment that comes back after a push asks for its line again", async (page, repo) => {
    repo.state.files = ["file-1.txt", "file-2.txt"]
    const file = page.getByTestId("git-pull-request-line-comment-file")
    const line = page.getByTestId("git-pull-request-line-comment-line")
    const open = async () => {
      await tab(page, "Branches")
      await openPull(page)
      await openComment(page)
      await file.waitFor()
    }
    const seen = async () => ({ file: (await file.innerText()).trim(), line: await line.inputValue(), text: await comment(page).inputValue(), send: await lineSend(page).count() })
    await open()
    await file.click()
    await page.getByRole("option", { name: "file-2.txt" }).click()
    await line.fill("7")
    await comment(page).fill("My own comment")
    repo.state.head = "d".repeat(40)
    await tab(page, "Changes")
    await open()
    assert.deepEqual(await seen(), { file: "file-2.txt", line: "", text: "My own comment", send: 0 })
    // Rewording the comment does not vouch for the old line.
    await comment(page).fill("My own words")
    await tab(page, "Changes")
    await open()
    assert.deepEqual(await seen(), { file: "file-2.txt", line: "", text: "My own words", send: 0 })
    await line.fill("9")
    await tab(page, "Changes")
    await open()
    assert.deepEqual(await seen(), { file: "file-2.txt", line: "9", text: "My own words", send: 1 })
    await lineSend(page).click()
    await comment(page).waitFor({ state: "detached" })
    assert.deepEqual(repo.writes().map(call => call.body), [
      { action: "line_comment", path: "file-2.txt", line: 9, commitId: "d".repeat(40), body: "My own words" },
    ])
  })

  await check("a line comment written before the files arrive never returns on an unseen file", async (page, repo) => {
    repo.state.files = ["file-1.txt", "file-2.txt"]
    let release = () => {}
    repo.state.holdFiles = new Promise<void>(resolve => { release = resolve })
    await tab(page, "Branches")
    await openPull(page)
    await openComment(page)
    await comment(page).fill("My own comment")
    await tab(page, "Changes")
    release()
    await settle(page, repo)
    await tab(page, "Branches")
    await openPull(page)
    await openComment(page)
    const file = page.getByTestId("git-pull-request-line-comment-file")
    await file.waitFor()
    assert.equal((await file.innerText()).trim(), "")
  })

  await check("reviewed staged files are asked for again after leaving the form", async (page, repo) => {
    repo.state.staged = true
    await typeForm(page)
    const publish = page.getByTestId("git-pull-request-publish-staged")
    const reviewed = page.getByTestId("git-pull-request-reviewed-staged").getByText("ready.txt", { exact: true })
    const submit = form(page).locator('button[type="submit"]')
    const fill = async () => {
      if (!await publish.isChecked()) await publish.check()
      await title(page).fill(TYPED.title)
      for (const [index, value] of ["topic", "Commit"].entries()) await page.getByTestId("git-pull-request-lifecycle").locator("input").nth(index).fill(value)
    }
    await fill()
    await page.getByTestId("git-pull-request-review-staged").click()
    await reviewed.waitFor()
    await submit.waitFor()
    await tab(page, "Changes")
    await tab(page, "Branches")
    await openForm(page)
    await fill()
    assert.deepEqual({ reviewed: await reviewed.count(), submit: await submit.count() }, { reviewed: 0, submit: 0 })
  })

  for (const closed of [false, true]) {
    const when = closed ? " while the pane is closed" : ""
    /** Sends, optionally closing the pane before the answer, then opens the pane afresh. */
    const sendAndReturn = async (page: Page, repo: ReturnType<typeof repository>, send: () => Promise<void>) => {
      let release = () => {}
      if (closed) repo.state.hold = new Promise<void>(resolve => { release = resolve })
      const answered = page.waitForFunction(() => (window as any).answered)
      await page.evaluate(() => {
        const send = window.fetch
        window.fetch = async (url, init) => {
          const response = await send(url, init)
          if (init?.method === "POST") setTimeout(() => { (window as any).answered = true }, 50)
          return response
        }
      })
      await send()
      if (closed) await show(page, { open: false })
      release()
      await answered
      await show(page, { open: false })
      await show(page, { open: true })
      await row(page, 1).waitFor()
      assert.equal(repo.writes().length, 1)
    }

    await check("a commit message is gone once committed" + when, async (page, repo) => {
      await openCommit(page)
      await commitMessage(page).fill("My own message")
      await sendAndReturn(page, repo, () => page.getByTestId("git-commit-submit").click())
      await openCommit(page)
      assert.equal(await commitMessage(page).inputValue(), "")
    })

    await check("a pull request's text is gone once created" + when, async (page, repo) => {
      await typeForm(page)
      await sendAndReturn(page, repo, () => form(page).locator('button[type="submit"]').click())
      await tab(page, "Branches")
      await openForm(page)
      const seen = await written(page)
      assert.notEqual(seen.title, TYPED.title)
      assert.equal(seen.body, "## Template")
    })

    await check("a review and a line comment are gone once sent" + when, async (page, repo) => {
      await tab(page, "Branches")
      await openPull(page)
      await review(page).fill("My own review")
      await sendAndReturn(page, repo, () => page.getByTestId("git-pull-request-review-comment").click())
      repo.state.calls.length = 0
      await tab(page, "Branches")
      await openPull(page)
      assert.equal(await review(page).inputValue(), "")
      await openComment(page)
      await page.getByTestId("git-pull-request-line-comment-path").fill("file-1.txt")
      await page.getByTestId("git-pull-request-line-comment-line").fill("1")
      await comment(page).fill("My own comment")
      await page.evaluate(() => { (window as any).answered = false })
      await sendAndReturn(page, repo, () => page.getByTestId("git-pull-request-line-comment-send").click())
      await tab(page, "Branches")
      await openPull(page)
      await openComment(page)
      assert.equal(await comment(page).inputValue(), "")
      // The closed panel's follow-up read of the pull request is dropped as an unhandled rejection.
    }, closed ? ["Codevalanche could not read that pull request."] : [])
  }
})
