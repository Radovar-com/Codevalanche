import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

const entry = `
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioActivityGitSection } from "@/app/studio/_components/CodevalancheStudioActivityGitSection"
  window.fetch = async (url, init) => {
    const answer = await window.respond({ view: new URL(url, location.href).searchParams.get("view"), body: init?.body ? JSON.parse(init.body) : null })
    return Response.json(answer, { status: answer.ok ? 200 : 409 })
  }
  createRoot(document.getElementById("root")).render(<CodevalancheStudioActivityGitSection workspaceId="demo" />)
`
type Call = { view: string | null; body: Record<string, unknown> | null }
const branch = (name: string, kind: "local" | "remote", current = false) => ({ name, kind, current, upstream: null, worktreePath: current ? "demo" : null })

test("the Git part of Activity says what really happened", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())

  async function mount(first: Record<string, unknown> = {}) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const calls: Call[] = []
    const server = { settings: true, state: {
      initialized: true, repositoryRoot: "demo", headSha: "a".repeat(40), currentBranch: "work", detached: false, upstream: "origin/work",
      ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, dirty: false, defaultBranch: "main", remotes: ["origin"],
      branches: [branch("work", "local", true), branch("main", "local"), branch("origin/main", "remote"), branch("origin/far", "remote")], ...first,
    } as Record<string, unknown> }
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
    await page.exposeFunction("respond", ({ view, body }: Call) => {
      calls.push({ view, body })
      if (body?.action === "commit_and_push") {
        server.state = { ...server.state, headSha: "b".repeat(40), dirty: false, unstaged: 0, ahead: 1 }
        return { ok: false, result: { ok: false, code: "git_command_failed", message: "The remote could not be reached.", state: server.state,
          progress: [{ phase: "committing" }, { phase: "committed" }, { phase: "pushing" }] } }
      }
      if (body) return { ok: true, result: { ok: true, code: "complete", state: server.state } }
      if (view === "settings") return server.settings ? { ok: true, settings: { effective: { branchPrefix: "", forcePushWithLease: true } } } : { ok: false }
      return { ok: true, state: server.state }
    })
    await page.goto("http://127.0.0.1/test")
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.getByRole("button", { name: "Git actions" }).waitFor()
    return { page, calls, server }
  }

  await t.test("a push that fails after the commit says the commit is there", async () => {
    const { page, calls } = await mount({ dirty: true, unstaged: 1 })
    await page.getByRole("button", { name: "Commit", exact: true }).click()
    await page.getByRole("textbox", { name: "Commit message" }).fill("made")
    await page.getByTestId("activity-git-commit-and-push").click()
    await page.getByText("The commit was made, but the push failed. The remote could not be reached.").waitFor()
    assert.equal(await page.getByTestId("activity-git-commit-form").count(), 0)
    await page.getByTestId("activity-git-push").click()
    await page.waitForFunction(() => !document.body.textContent!.includes("the push failed"))
    assert.equal(calls.filter(call => call.body).at(-1)!.body!.expectedHeadSha, "b".repeat(40))
  })

  await t.test("Push says it is a forced push also after a settings read that failed", async () => {
    const { page, server } = await mount({ ahead: 1 })
    server.settings = false
    await page.reload()
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.locator('[data-testid="activity-git-push"][data-force-push="false"]').waitFor()
    server.settings = true
    await page.getByRole("button", { name: "Git actions" }).click()
    await page.getByRole("menuitem", { name: "Refresh Git state" }).click()
    await page.locator('[data-testid="activity-git-push"][data-force-push="true"]').waitFor()
  })

  await t.test("a branch that is only on the server can be opened", async () => {
    const { page, calls } = await mount()
    await page.getByRole("button", { name: "Git branch" }).click()
    const picker = page.getByTestId("activity-git-branch-picker")
    await picker.getByRole("menuitem", { name: "origin/far" }).waitFor()
    assert.equal(await picker.getByRole("menuitem", { name: "origin/main" }).count(), 0, "main is already here")
    await picker.getByRole("menuitem", { name: "origin/far" }).click()
    await page.waitForFunction(() => !document.querySelector('[data-testid="activity-git-branch-picker"]'))
    assert.equal(calls.filter(call => call.body).at(-1)!.body!.name, "origin/far")
  })
})
