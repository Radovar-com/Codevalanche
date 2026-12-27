import { textsByLanguage } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import { build } from "esbuild"
import { wrapCodevalancheUntrustedData } from "../../lib/agent/codevalancheUntrustedDataEnvelope.ts"
import { parseGithubTaskInput } from "../../lib/codevalanche/workspace/git/githubTaskInput.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { taskSourceKey } from "../../app/studio/_components/taskIntake.ts"

const issue = "https://github.com/octo/repo/issues/7"
const editor = (page: Page) => page.getByLabel("Task", { exact: true })
const send = (page: Page) => page.locator('button[type="submit"]').click()
const source = (page: Page) => page.getByTestId("github-task-source")
const count = (page: Page) => page.evaluate(() => (window as any).attempts.length)
const existing = (page: Page) => page.getByText("Open the existing task to add details")
const switchTo = (page: Page, id: string) => page.evaluate(id => (window as any).setScope(id), id)

async function paste(page: Page, link: string) {
  await editor(page).evaluate((element, text) => {
    const data = new DataTransfer()
    data.setData("text/plain", text)
    element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }))
  }, link)
}
async function preview(page: Page, link: string) {
  await paste(page, link)
  await source(page).waitFor()
}

test("all 17 interface languages explain why a repeated send stopped", () => {
  const labels = Object.values(textsByLanguage("copy.taskIntake.")).map(texts => texts["copy.taskIntake.duplicate"].trim())
  // Close relatives (Danish and Norwegian, Malay and Indonesian) may rightly share a sentence.
  assert.ok(new Set(labels).size >= 18)
  assert.ok(labels.every(Boolean))
})

test("accepted reports across windows and missing destinations", async t => {
  const bundle = await build({ entryPoints: ["tests/fixtures/github-task/composer.tsx"], bundle: true, charset: "utf8", jsx: "automatic", write: false })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const errors: string[] = []
  const context = await browser.newContext()
  context.setDefaultTimeout(4000)
  let description = "Synthetic report"
  let status = 200
  let code = ""
  let delay: Promise<void> | null = null
  const checks: string[] = []
  await context.route("**/*", async route => {
    const url = new URL(route.request().url())
    if (url.origin !== "http://127.0.0.1") { errors.push(url.origin); return route.abort() }
    if (url.pathname === "/task") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (url.pathname === "/api/codevalanche/workspaces/workspace/github-task") {
      assert.equal(route.request().postDataJSON().action, "read")
      const link = route.request().postDataJSON().input as string
      const target = parseGithubTaskInput(link)!
      const context = wrapCodevalancheUntrustedData({ source: "GitHub issue octo/repo",
        content: "Source: " + link + "\n\nTitle: Example\n\nDescription:\n" + description })
      return route.fulfill({ json: { ok: true, task: { target,
        title: "Example", context, unavailableFiles: [], truncated: false } } })
    }
    if (url.pathname === "/api/codevalanche/workspaces/workspace/conversation") {
      assert.equal(route.request().method(), "GET")
      assert.equal(url.searchParams.get("limit"), "1")
      checks.push(url.searchParams.get("conversationId")!)
      await delay
      return route.fulfill({ status, json: { ok: status === 200, code } })
    }
    return route.abort()
  })
  async function mount(id: string) {
    const page = await context.newPage()
    page.on("pageerror", e => errors.push(e.message))
    await page.goto("http://127.0.0.1/task")
    await page.evaluate(() => {
      const w = window as any
      w.attempts = []
      Object.defineProperty(w, "submission", { set: value => w.attempts.push(value) })
    })
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await editor(page).waitFor()
    await switchTo(page, id)
    return page
  }
  await t.test("GitHub", async () => {
    const link = issue
    const a = await mount("same")
    const b = await mount("same")
    await preview(a, link)
    await preview(b, link)
    await a.evaluate(() => (window as any).refuse = true)
    await send(a)
    const key = taskSourceKey({ tenantId: "fixture-tenant", userId: "fixture-user" }, "workspace",
      parseGithubTaskInput(link)!)!
    await a.evaluate(key => navigator.locks.request(key, () => undefined), key)
    assert.equal(await count(a), 0)
    await a.evaluate(() => (window as any).refuse = false)
    await send(a)
    await source(a).waitFor({ state: "hidden" })
    assert.equal(await count(a), 1)
    await send(b)
    await b.waitForFunction(() => (window as any).attempts.length || document.querySelector('[role="status"]'))
    assert.equal(await count(b), 0)
    await b.getByText(/Already sent/).waitFor()
    await editor(b).fill("Check this extra detail")
    await b.getByText(/Already sent/).waitFor({ state: "hidden" })
    await send(b)
    await source(b).waitFor({ state: "hidden" })
    assert.equal(await count(b), 1)
    const retry = await mount("same")
    await preview(retry, link)
    await send(retry)
    await retry.getByText(/Already sent/).waitFor()
    assert.equal(await count(retry), 0)
    await retry.getByLabel("Remove report").click()
    description = "Updated description"
    await preview(retry, link)
    await send(retry)
    await source(retry).waitFor({ state: "hidden" })
    assert.equal(await count(retry), 1)
    assert.equal(await retry.evaluate(() => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("codevalanche:task-source:"))
      .some(([key, value]) => /Synthetic|Updated|extra detail/u.test(key + value))), false)
    assert.deepEqual(checks, [])
    await a.close(); await b.close(); await retry.close()
  })

  await t.test("only a confirmed deletion reopens the preview, never a transient failure", async () => {
    const page = await mount("replacement")
    for (const answer of [[503, ""], [404, ""], [410, "other"], [200, ""]] as const) {
      ;[status, code] = answer
      await paste(page, issue)
      assert.match(await existing(page).getAttribute("href") ?? "", /conversationId=same$/u)
      await page.getByText("Cancel").click()
    }
    status = 410; code = "conversation_permanently_deleted"
    await preview(page, issue)
    assert.equal(await count(page), 0)
    const contender = await mount("contender")
    await preview(contender, issue)
    await send(page)
    await source(page).waitFor({ state: "hidden" })
    assert.equal(await count(page), 1)
    await send(contender)
    assert.match(await existing(contender).getAttribute("href") ?? "", /conversationId=replacement$/u)
    assert.equal(await count(contender), 0)
    assert.deepEqual(checks, Array(6).fill("same"))
    const differentIssue = issue.replace("/7", "/9")
    const original = await mount("original")
    await preview(original, differentIssue)
    await send(original)
    await source(original).waitFor({ state: "hidden" })
    assert.equal(await count(original), 1)
    await original.close()
    const key = taskSourceKey({ tenantId: "fixture-tenant", userId: "fixture-user" }, "workspace", parseGithubTaskInput(differentIssue)!)!
    const late = Promise.withResolvers<void>()
    delay = late.promise
    const checking = page.waitForRequest("**/conversation?*")
    await paste(page, differentIssue)
    await checking
    await page.evaluate(key => localStorage.setItem(key, "newer"), key)
    late.resolve()
    await existing(page).waitFor()
    assert.match(await existing(page).getAttribute("href") ?? "", /conversationId=newer$/u)
    delay = null
    await page.getByText("Cancel").click()
    await preview(page, differentIssue)
    assert.equal(await count(page), 1)
    await send(page)
    await source(page).waitFor({ state: "hidden" })
    assert.equal(await count(page), 2)
  })
  await t.test("simultaneous windows, then the materialized task in another language", async () => {
    const another = issue.replace("/7", "/8")
    const first = await mount("draft-new")
    const second = await mount("draft-new")
    await preview(first, another)
    await preview(second, another)
    await Promise.all([send(first), send(second)])
    const key = taskSourceKey({ tenantId: "fixture-tenant", userId: "fixture-user" }, "workspace", parseGithubTaskInput(another)!)!
    await first.waitForFunction(key => localStorage.getItem(key) === "conversation-a", key)
    await first.evaluate(key => navigator.locks.request(key, () => undefined), key)
    assert.equal(await count(first) + await count(second), 1)
    const followup = await mount("conversation-a")
    await followup.evaluate(() => (window as any).changeLocale("ro"))
    await preview(followup, another)
    await send(followup)
    await followup.getByText(textsByLanguage("copy.taskIntake.").ro!["copy.taskIntake.duplicate"]).waitFor()
    assert.equal(await count(followup), 0)
  })
  assert.deepEqual(errors, [])
})
