import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import { build } from "esbuild"
import {
  buildCodevalancheStudioGitDiscardHunkRequest, buildCodevalancheStudioGitDiscardRequest,
  isCodevalancheStudioGitDiscardPromptCurrent, openCodevalancheStudioGitDiscardPrompt,
} from "../../app/studio/_components/codevalancheStudioGitDiscardConfirmation.ts"

test("file and hunk discard authorizations keep the reviewed root even with matching status tokens", () => {
  const initial = { workspaceId: "demo", repositoryRoot: "original", statusToken: "same" }
  const other = { ...initial, repositoryRoot: "replacement" }
  const prompt = openCodevalancheStudioGitDiscardPrompt({ ...initial, paths: ["file"] })
  assert.ok(prompt)
  const hunk = { ...prompt, path: "file", group: "unstaged", hunkIndex: 0, hunkHeader: "@@ -1 +1 @@" }
  assert.equal(isCodevalancheStudioGitDiscardPromptCurrent(prompt, initial), true)
  assert.equal(isCodevalancheStudioGitDiscardPromptCurrent(prompt, other), false)
  assert.equal(buildCodevalancheStudioGitDiscardRequest(prompt, other), null)
  assert.equal(buildCodevalancheStudioGitDiscardHunkRequest(hunk, other), null)
  for (const command of [buildCodevalancheStudioGitDiscardRequest(prompt, initial), buildCodevalancheStudioGitDiscardHunkRequest(hunk, initial)]) {
    assert.equal(command?.expectedRepositoryRoot, "original")
    assert.equal(command?.statusToken, "same")
  }
})

const entry = `
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { setCodevalancheStudioAgentCopyScope } from "@/app/studio/_components/codevalancheStudioAgentCopyScope"
  import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
  import { CodevalancheStudioActivityGitSection } from "@/app/studio/_components/CodevalancheStudioActivityGitSection"
  import { CodevalancheStudioActivitySnapshotProvider, useCodevalancheStudioActivitySnapshot } from "@/app/studio/_components/codevalancheStudioActivitySnapshot"
  import { useCodevalancheStudioChangedFileCount } from "@/app/studio/_components/useCodevalancheStudioChangedFileCount"

  import {installCodevalancheLocalizationSource, refreshCodevalancheLocalization} from "@/lib/localization/codevalancheLocalizationRuntime"
  window.romanian = async () => {
    installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: "ro", timeFormat: "24-hour" }, writable: false }))
    await refreshCodevalancheLocalization({invalidate:true})
  }
  window.delivered = []
  window.fetch = async (url, init) => {
    const params = new URL(url, location.href).searchParams
    const copy = params.get("agentConversationId"), view = params.get("view")
    const call = { copy, ignoreWhitespace: params.get("ignoreWhitespace"), view: new URL(url, location.href).pathname.endsWith("/files") ? "files" : view, head: params.get("headRefName"), body: init?.body && JSON.parse(init.body) }
    if (view === "diff") window.diffStarted = true
    const result = await window.respond(call)
    window.delivered.push(call)
    return Response.json(result, { status: result.code === "status_stale" ? 409 : 200 })
  }
  window.select = id => flushSync(() => setCodevalancheStudioAgentCopyScope("demo", id))
  function Studio() {
    const count = useCodevalancheStudioChangedFileCount({ workspaceId: "demo" })
    // The main conversation stays open while the active worker changes.
    const value = useCodevalancheStudioActivitySnapshot({ workspaceId: "demo", workspaceRoot: "demo", enabled: true })
    window.reread = () => value.refresh({force:true})
    return <>
      <output>{count ?? "none"}</output>
      <CodevalancheStudioActivitySnapshotProvider value={value}>
        <CodevalancheStudioActivityGitSection workspaceId="demo" />
      </CodevalancheStudioActivitySnapshotProvider>
      <CodevalancheStudioGitChangesPanel workspaceId="demo" conversationId="main-chat" />
    </>
  }
  window.select("first")
  const root = createRoot(document.getElementById("root"))
  flushSync(() => root.render(<Studio/>))
`

type Request = { ignoreWhitespace?: string | null; copy: string | null; view: string | null; head: string | null; body?: Record<string, unknown> }

function answer({ copy, view, ignoreWhitespace }: Request, headSha: string | null = "a".repeat(40), branch: string | null = copy === "first" ? "main" : "fix/title", persistedDefault = false) {
  const paths = copy === "first" ? ["first.txt"] : ["second.txt", "extra.txt"]
  const changes = { repositoryRoot: copy, agentCopyReadOnly: copy === "second", statusToken: "token-" + copy, branch, headSha,
    staged: [], unstaged: paths.map(path => ({ path, indexStatus: " ", worktreeStatus: "M", renamedFrom: null })),
    untracked: [], diffTotals: null }
  if (view === "changes-count") return { changedFileCount: paths.length, ok: true }
  if (view === "changes") return { changes, ok: true }
  if (view === "activity") return { ok: true, activity: { generatedAt: "2026-01-01T10:00:00Z", isGitRepo: true } }
  if (view === "activity-git") {
    const git = { initialized: true, repositoryRoot: copy, agentCopyReadOnly: changes.agentCopyReadOnly, headSha: changes.headSha, currentBranch: branch, detached: branch === null,
      defaultBranch: "main", upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: paths.length, untracked: 0,
      conflicted: 0, dirty: true, remotes: [], branches: [] }
    return { ok: true, state: git }
  }
  if (view === "files") return { ok: true, path: "first.txt", content: "edited-first\n" }
  if (view === "diff") {
    const pressed = ignoreWhitespace == null ? persistedDefault : ignoreWhitespace === "1"
    const overrideNotice = ignoreWhitespace == null ? null : (pressed ? "Ignoring" : "Showing") + " whitespace for this diff only. The saved default stays " + (persistedDefault ? "on." : "off.")
    return { ok: true, diff: {
      whitespace: { ignoreWhitespace: pressed, persistedDefault, source: overrideNotice ? "override" : "default" },
      whitespaceControl: { label: "Ignore whitespace", pressed, nextOverrideParam: pressed ? "0" : "1", overrideNotice },
      patch: "@@ -1 +1 @@\n-old\n+edited-" + copy + "\n", hunks: [{ index: 0, header: "@@ -1 +1 @@", added: 1, deleted: 1 }],
    } }
  }
  return { ok: false }
}

function latch() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

const selected = (page: Page, copy: string | null) => page.evaluate(id => (window as any).select(id), copy)
const openFile = (page: Page, copy: string) => page.getByTestId("git-change-open-unstaged:" + copy + ".txt")
const selectFile = (page: Page, copy: string) => page.getByTestId("git-change-select-unstaged:" + copy + ".txt")

test("Git follows the working copy even if responses arrive out of order", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
    plugins: [{ name: "plain-code-editor", setup(builder) {
      // Only replace the embedded code editor, leaving all file reads and writes in the real panel.
      builder.onResolve({ filter: /\/CodevalancheStudioCodeEditor$/ }, args => ({ path: args.path, namespace: "editor" }))
      builder.onLoad({ filter: /.*/, namespace: "editor" }, () => ({
        contents: 'export default ({value,onChange}) => <textarea id="code" value={value} onChange={e=>onChange(e.target.value)}/>',
        resolveDir: process.cwd(), loader: "tsx",
      }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())

  async function mount(wait?: (request: Request) => Promise<void>, respond = answer) {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    const calls: Request[] = []
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
    await page.exposeFunction("respond", async (request: Request) => {
      calls.push(request)
      await wait?.(request)
      return respond(request)
    })
    await page.goto("http://127.0.0.1/test")
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.getByText("main", { exact: true }).waitFor()
    return { page, calls, errors }
  }

  await t.test("the original selection and diff disappear before the next change list arrives", async () => {
    const pending = latch()
    const { page, calls, errors } = await mount(async call => {
      if (call.copy === "second" && call.view === "changes") await pending.ready
    })
    await openFile(page, "first").click()
    await page.getByText(/edited-first/).first().waitFor()
    await selectFile(page, "first").click()
    const stage = page.getByTestId("git-changes-stage")
    await stage.waitFor()
    await page.locator("output").getByText("1", { exact: true }).waitFor()
    await selected(page, "second")
    await page.getByText("fix/title", { exact: true }).waitFor()
    await page.locator("output").getByText("2", { exact: true }).waitFor()
    assert.deepEqual({ stage: await stage.count(), first: await openFile(page, "first").count(), staleDiff: await page.getByText(/edited-first/).count() },
      { stage: 0, first: 0, staleDiff: 0 }, "selection and diff must not carry over to another copy")
    pending.release()
    await openFile(page, "second").click()
    await page.getByText(/edited-second/).first().waitFor()
    await selectFile(page, "second").click()
    await stage.click()
    assert.deepEqual(calls.filter(call => call.body).map(({ copy, body }) => [copy, body]), [
      ["second", { action: "stage", paths: ["second.txt"], statusToken: "token-second", expectedRepositoryRoot: "second" }],
    ])
    assert.deepEqual(calls.filter(call => call.head).map(call => [call.copy, call.head]), [["first", "main"], ["second", "fix/title"]])
    assert.deepEqual(errors, [])
  })

  await t.test("an earlier count and file list arriving last cannot replace the active copy", async () => {
    const pending = latch()
    const { page, errors } = await mount(async call => {
      if (call.copy === "first" && call.view?.startsWith("changes")) await pending.ready
    })
    await selected(page, "second")
    await openFile(page, "second").waitFor()
    await page.locator("output").getByText("2", { exact: true }).waitFor()
    pending.release()
    await page.waitForFunction(() => (window as any).delivered.filter((c: Request) =>
      c.copy === "first" && c.view?.startsWith("changes")).length === 2)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator("output").textContent(), "2")
    assert.equal(await openFile(page, "first").count(), 0)
    assert.equal(await openFile(page, "second").count(), 1)
    assert.deepEqual(errors, [])
  })

  await t.test("a late diff cannot replace the new branch's diff", async () => {
    const pending = latch()
    const { page, errors } = await mount(async call => {
      if (call.copy === "first" && call.view === "diff") {
        await pending.ready
      }
    })
    await openFile(page, "first").click()
    await page.waitForFunction(() => (window as any).diffStarted)
    await selected(page, "second")
    await openFile(page, "second").click()
    await page.getByText(/edited-second/).first().waitFor()
    pending.release()
    await page.waitForFunction(() => (window as any).delivered.some((c: Request) => c.copy === "first" && c.view === "diff"))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.getByText(/edited-first/).count(), 0)
    assert.ok(await page.getByText(/edited-second/).count())
    assert.deepEqual(errors, [])
  })

  await t.test("a worktree patch does not offer a write into the project", async () => {
    const { page, calls, errors } = await mount()
    await selected(page, "second")
    await openFile(page, "second").click()
    await page.getByText(/edited-second/).first().waitFor()
    assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).count(), 0)
    assert.match(await page.getByTestId("git-changes-scope").innerText(), /Uncommitted changes in the agent's copy/)
    assert.equal(await page.getByText(/agent's copy of the project can only be viewed/).count(), 0)
    assert.ok(await page.getByText(/Direct editing is unavailable/).isVisible())
    assert.ok(await page.getByTestId("git-changes-hunk-stage-0").isEnabled())
    assert.ok(await page.getByTestId("git-changes-hunk-discard-0").isEnabled())
    assert.deepEqual(calls.filter(c => c.view === "files"), [])
    assert.deepEqual(errors, [])
  })

  await t.test("Romanian Git uses the native whitespace state and translates temporary overrides", async () => {
    const { page, calls, errors } = await mount()
    await page.evaluate(() => (window as any).romanian())
    await openFile(page, "first").click()
    const toggle = page.getByTestId("git-changes-ignore-whitespace")
    const notice = page.getByTestId("git-changes-ignore-whitespace-notice")
    assert.equal((await toggle.innerText()).trim(), "Ignoră spațiile")
    assert.equal(await toggle.getAttribute("aria-pressed"), "false")
    assert.equal(await notice.count(), 0)
    assert.match(await page.getByTestId("git-changes-scope").innerText(), /folderul proiectului/)
    for (const pressed of [true, false]) {
      await toggle.click()
      await notice.waitFor()
      assert.equal(await toggle.getAttribute("aria-pressed"), String(pressed))
      assert.equal(await notice.innerText(), "Doar pentru acest diff. Implicit, spațiile sunt afișate.")
    }
    assert.deepEqual(calls.filter(c => c.view === "diff").map(c => c.ignoreWhitespace), [null, "1", "0"])
    await selected(page, "second")
    await openFile(page, "second").click()
    await toggle.waitFor()
    assert.equal(await notice.count(), 0)
    assert.match(await page.getByTestId("git-changes-scope").innerText(), /copia agentului/)
    assert.ok(await page.getByText(/Nu poți edita textul aici/).isVisible())
    assert.deepEqual(errors, [])
  })

  await t.test("a temporary view with whitespace shown keeps a saved ignore preference", async () => {
    const { page, calls, errors } = await mount(undefined, call => answer(call, undefined, undefined, true))
    await page.evaluate(() => (window as any).romanian())
    await openFile(page, "first").click()
    const toggle = page.getByTestId("git-changes-ignore-whitespace")
    assert.equal(await toggle.getAttribute("aria-pressed"), "true")
    await toggle.click()
    assert.equal(await page.getByTestId("git-changes-ignore-whitespace-notice").innerText(),
      "Doar pentru acest diff. Implicit, spațiile sunt ignorate.")
    assert.equal(await toggle.getAttribute("aria-pressed"), "false")
    assert.deepEqual(calls.filter(c => c.view === "diff").map(c => c.ignoreWhitespace), [null, "0"])
    assert.deepEqual(calls.filter(c => c.body), [])
    assert.deepEqual(errors, [])
  })

  await t.test("a regular project can still edit, with the same conversation on both file requests", async () => {
    const { page, calls, errors } = await mount()
    await openFile(page, "first").click()
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await page.locator("#code").fill("Updated segment")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await page.locator("#code").waitFor({ state: "detached" })
    assert.deepEqual(calls.filter(call => call.view === "files").map(c => [c.copy, c.body?.path]), [
      ["first", undefined], ["first", "first.txt"],
    ])
    assert.deepEqual(errors, [])
  })

  async function startCommit(page: Page) {
    await page.getByText("Commit", { exact: true }).first().click()
    const form = page.getByTestId("activity-git-commit-form")
    await form.locator("textarea").fill("First copy only")
    await form.locator('button[type="submit"]').click()
    const confirm = page.getByText("Continue", { exact: true })
    await confirm.waitFor()
    return { form, confirm }
  }

  await t.test("a confirmation sends the branch and HEAD from before a background reread", async () => {
    let head = "a".repeat(40)
    const { page, calls, errors } = await mount(undefined, call => answer(call, head))
    const { confirm } = await startCommit(page)
    head = "b".repeat(40)
    await page.evaluate(() => (window as any).reread())
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await confirm.click()
    assert.deepEqual(calls.filter(c => c.body).map(c => c.body), [{
      surface: "activity_git", action: "commit", message: "First copy only", confirmDefaultBranch: true,
      expectedRepositoryRoot: "first", expectedBranch: "main", expectedHeadSha: "a".repeat(40),
    }])
    assert.deepEqual(errors, [])
  })

  await t.test("an unborn branch sends an explicit null HEAD", async () => {
    const { page, calls, errors } = await mount(undefined, call => answer(call, null))
    const { confirm } = await startCommit(page)
    await confirm.click()
    const commits = calls.filter(c => c.body?.action === "commit")
    assert.equal(commits.length, 1)
    assert.equal(commits[0]?.body?.expectedHeadSha, null)
    assert.equal(commits[0]?.body?.expectedBranch, "main")
    assert.deepEqual(errors, [])
  })

  await t.test("a detached HEAD sends an explicit null branch when creating a branch", async () => {
    let detached = false
    const { page, calls, errors } = await mount(undefined, call => answer(call, undefined, detached ? null : "main"))
    detached = true
    await page.evaluate(() => (window as any).reread())
    await page.getByText("Detached HEAD", { exact: true }).waitFor()
    await page.getByRole("button", { name: "Git branch", exact: true }).click()
    await page.getByTestId("activity-git-branch-picker").locator("input").fill("topic")
    await page.getByRole("button", { name: "Create branch", exact: true }).click()
    const actions = calls.filter(c => c.body?.action === "create_branch")
    assert.equal(actions.length, 1)
    assert.equal(actions[0]?.body?.expectedBranch, null)
    assert.equal(actions[0]?.body?.expectedHeadSha, "a".repeat(40))
    assert.deepEqual(errors, [])
  })

  await t.test("Activity names the ignored files that stopped a branch change, not Git's words", async () => {
    const { page, errors } = await mount(undefined, call => {
      if (call.body) return { ok: false, result: { ok: false, code: "ignored_files_in_the_way", message: "raw words of the server", files: [".env"] } }
      const reply = answer(call) as { state?: object }
      return reply.state ? { ...reply, state: { ...reply.state, dirty: false, unstaged: 0,
        branches: ["main", "topic"].map(name => ({ name, kind: "local", current: name === "main", upstream: null, worktreePath: null })) } } : reply
    })
    await page.getByRole("button", { name: "Git branch", exact: true }).click()
    await page.getByRole("menuitem", { name: "topic" }).click()
    await page.getByText("it would replace yours: .env. Move or rename them, then try again.").waitFor()
    assert.equal(await page.getByText(/raw words/).count(), 0)
    assert.deepEqual(errors, [])
  })

  await t.test("Activity names the ignored files that stopped a pull, not Git's words", async () => {
    const { page, calls, errors } = await mount(undefined, call => {
      if (call.body) return { ok: false, result: { ok: false, code: "ignored_files_in_the_way", message: "raw words of the server", files: [".env"] } }
      const reply = answer(call) as { state?: object }
      return reply.state ? { ...reply, state: { ...reply.state, dirty: false, unstaged: 0, behind: 1, defaultBranch: "trunk", remotes: ["origin"], upstream: "origin/main" } } : reply
    })
    await page.getByRole("button", { name: /pull/iu }).click()
    await page.getByText("it would replace yours: .env. Move or rename them, then try again.").waitFor()
    assert.deepEqual(calls.flatMap(call => call.body?.action ?? []), ["pull"])
    assert.equal(await page.getByText(/raw words/).count(), 0)
    assert.deepEqual(errors, [])
  })

  for (const surface of ["Activity", "Changes"]) {
    await t.test(surface + " reports a stale target without raw error codes or replay", async () => {
      const { page, calls, errors } = await mount(undefined, call => call.body
        ? { ok: false, code: "status_stale", error: "codevalanche_workspace_git_status_stale: target changed" }
        : answer(call))
      if (surface === "Activity") {
        const { confirm } = await startCommit(page)
        await confirm.click()
      } else {
        await selectFile(page, "first").click()
        await page.getByTestId("git-changes-stage").click()
      }
      await page.getByText("The project changed. Refresh it and try again.", { exact: true }).waitFor({ timeout: 3500 })
      assert.equal(await page.getByText(/status_stale/).count(), 0)
      assert.equal(calls.filter(c => c.body).length, 1)
      assert.deepEqual(errors, [])
    })
  }

  await t.test("an activity refresh replacing the repository under the same conversation retires the approval", async () => {
    let replaced = false
    const { page, calls, errors } = await mount(undefined, call => answer(
      replaced && call.view === "activity-git" ? { ...call, copy: "second" } : call))
    const { form, confirm } = await startCommit(page)
    replaced = true
    await page.evaluate(() => (window as any).reread())
    await page.getByText("fix/title", { exact: true }).waitFor()
    if (await confirm.count()) await confirm.click()
    assert.deepEqual(calls.filter(c => c.body), [])
    assert.equal(await form.count(), 0)
    assert.equal(await confirm.count(), 0)
    assert.deepEqual(errors, [])
  })

  await t.test("a confirmation on the default branch cannot be carried into another branch", async () => {
    const { page, calls, errors } = await mount()
    const { form, confirm } = await startCommit(page)
    await selected(page, "second")
    await page.getByText("fix/title", { exact: true }).waitFor()
    if (await confirm.count()) await confirm.click()
    assert.deepEqual(calls.filter(c => c.body), [])
    assert.equal(await form.count(), 0)
    assert.equal(await confirm.count(), 0)
    await page.getByText("Commit", { exact: true }).first().click()
    await form.locator("textarea").fill("Second copy only")
    await form.locator('button[type="submit"]').click()
    assert.deepEqual(calls.filter(c => c.body).map(c => [c.copy, c.body]), [
      ["second", { surface: "activity_git", action: "commit", message: "Second copy only", expectedRepositoryRoot: "second", expectedBranch: "fix/title", expectedHeadSha: "a".repeat(40) }],
    ])
    assert.deepEqual(errors, [])
  })
})
