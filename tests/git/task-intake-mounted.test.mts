import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { studioTaskIntakeCopy } from "../../lib/localization/codevalancheStudioTaskIntakeCopy.ts"
import { wrapCodevalancheUntrustedData } from "../../lib/agent/codevalancheUntrustedDataEnvelope.ts"
import { parseGithubTaskInput, readGithubTaskContext } from "../../lib/codevalanche/workspace/git/githubTaskInput.ts"
import { matchesIssueRequest, taskSourceKey } from "../../app/studio/_components/taskIntake.ts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

const issue = "https://github.com/octo/repo/issues/7"
const slack = "https://demo.slack.com/archives/C123/p1760000000000000"
const target = parseGithubTaskInput(issue)!
const task = {
  target, title: "Test", unavailableFiles: [], truncated: false,
  context: wrapCodevalancheUntrustedData({ source: "GitHub issue octo/repo",
    content: `Source: ${issue}\n\nTitle: Test\n\nDescription:\nBroken\n\nComments:\nMore details` }),
}

test("all 17 task intake translations include the review, refusal and return actions", () => {
  assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.length >= 18)
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const labels = studioTaskIntakeCopy(tag)
    assert.ok(Object.values(labels).every(value => value.trim()), tag)
    if (tag !== "en") assert.notEqual(labels.review, studioTaskIntakeCopy("en").review)
  }
})

test("native envelope, normalized identity, refusal and scoped source keys", () => {
  assert.equal(readGithubTaskContext(task.context)?.target.url, issue)
  assert.ok(matchesIssueRequest("/issue 7", task))
  assert.ok(!matchesIssueRequest("/issue 8", task))
  assert.ok(!matchesIssueRequest(issue, { ...task, context: task.context + " x" }))
  assert.ok(!matchesIssueRequest(issue.replace("octo", "other"), task))
  const subject = { tenantId: "tenant", userId: "user" }
  const key = taskSourceKey(subject, "project", target)
  assert.equal(key, taskSourceKey(subject, "project", parseGithubTaskInput(issue.replace("octo", "OCTO") + "#issuecomment-42")!))
  assert.notEqual(key, taskSourceKey(subject, "other", target))
  assert.notEqual(key, taskSourceKey({ ...subject, userId: "other" }, "project", target))
})

test("real send admission binds only the created conversation and keeps context out of display text", async () => {
  const { createAgentChatSubmitFixture } = await import("../_helpers/agentChatSubmitFixture.mts")
  {
    const report = task
    const keys: string[] = []
    const starts: string[] = []
    const visible: (string | undefined)[] = []
    const context = { workspaceId: "ws", conversationId: "draft-new", conversationKey: "ws:draft-new", selectedPath: null, projectContext: null }
    const fixture = createAgentChatSubmitFixture({
      context,
      ports: {
        materializeDraftConversationForSubmit: async draft => ({
          draft: { ...draft, conversationId: "created" },
          runContext: { ...context, conversationId: "created", conversationKey: "ws:created" },
        }),
        runCodevalancheDesktopAgentProtocolDraft: async draft => {
          starts.push(draft.body)
          visible.push(draft.displayBody)
        },
      },
      entry: { chatInputRef: { current: { value: "Check locally" } as HTMLTextAreaElement } },
    })
    const outcome = await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, {
      githubTaskContext: report.context, onTaskAdmitted: key => keys.push(key),
    })
    assert.equal(outcome, "accepted")
    assert.deepEqual(keys, ["ws:created"])
    assert.deepEqual(visible, ["Check locally"])
    assert.deepEqual(starts, ["Check locally\n\n" + report.context])
  }
})

test("composer previews, refuses, binds once, resumes and returns to the right source", async t => {
  const bundle = await build({ entryPoints: ["tests/fixtures/github-task/composer.tsx"], bundle: true, charset: "utf8", jsx: "automatic", write: false })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  page.setDefaultTimeout(5000)
  const calls: Record<string, unknown>[] = []
  await page.context().route("**/*", route => {
    const url = new URL(route.request().url())
    if (url.href === "http://127.0.0.1/task") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (url.href !== "http://127.0.0.1/api/codevalanche/workspaces/workspace/github-task") return route.abort()
    const body = route.request().postDataJSON()
    calls.push(body)
    return route.fulfill({ json: { ok: true, task } })
  })
  async function mount() {
    await page.goto("http://127.0.0.1/task")
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await editor.waitFor()
  }
  const editor = page.getByLabel("Task", { exact: true })
  const submit = page.locator('button[type="submit"]')
  const source = page.getByTestId("github-task-source").locator("a")
  async function paste(value: string) {
    await editor.evaluate((element, text) => {
      const data = new DataTransfer()
      data.setData("text/plain", text)
      element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }))
    }, value)
  }
  const submission = () => page.evaluate(() => (window as any).submission)
  await mount()
  await page.evaluate(() => (window as any).restrict(true))
  await paste(issue)
  await page.getByText("Select only the matching project.").waitFor()
  assert.equal(calls.length, 0)
  await page.evaluate(() => (window as any).restrict(false))
  await editor.fill("/issue 7")
  await editor.press("Enter")
  await page.getByText(/More details/).waitFor()
  assert.equal(await source.getAttribute("href"), issue)
  assert.equal(await submission(), undefined)
  await page.evaluate(() => (window as any).restrict(true))
  await submit.click()
  await page.getByText("Select only the matching project.").waitFor()
  assert.equal(await submission(), undefined)
  await page.evaluate(() => (window as any).restrict(false))
  await editor.fill("Test twice")
  await paste(issue + "#issuecomment-12")
  await source.waitFor()
  assert.equal(await editor.inputValue(), "Test twice")
  await page.evaluate(() => (window as any).refuse = true)
  await submit.click()
  assert.equal(await submission(), undefined)
  const other = await page.context().newPage()
  other.setDefaultTimeout(5000)
  await other.goto("http://127.0.0.1/task")
  await other.addScriptTag({ content: bundle.outputFiles[0]!.text })
  await other.getByLabel("Task", { exact: true }).fill("/issue 7")
  await other.getByLabel("Task", { exact: true }).press("Enter")
  await other.getByText(/More details/).waitFor()
  await page.evaluate(() => (window as any).refuse = false)
  await submit.click()
  await page.waitForFunction(() => !!(window as any).submission)
  await other.locator('button[type="submit"]').click()
  await other.getByText("Open the existing task to add details").waitFor()
  assert.equal(await other.evaluate(() => (window as any).submission), undefined)
  await other.close()
  const sent = await submission()
  assert.equal(sent.displayBody, "Test twice")
  assert.equal(readGithubTaskContext(sent.body)?.target.url, issue)
  await mount()
  await paste(issue)
  const existing = page.getByText("Open the existing task to add details")
  assert.equal(await existing.getAttribute("href"), "/studio?workspaceId=workspace&conversationId=conversation-a")
  assert.equal(await submission(), undefined)
  await page.evaluate(() => (window as any).setScope("conversation-a"))
  await paste(issue)
  await page.getByText(/More details/).waitFor()
  await page.getByText("Refresh", { exact: true }).click()
  await page.getByText(/More details/).waitFor()
  await page.getByLabel("Remove report").click()
  await page.evaluate(prompt => (window as any).setRun({ id: "run", status: "completed", prompt, summary: "Passed" }), sent.body)
  await page.getByText("Update the issue with what was done").click()
  assert.ok(calls.every(call => call.action === "read"))
  await page.getByText("Confirm and post").click()
  await page.getByText("Comment posted.").waitFor()
  assert.deepEqual(calls.at(-1), { action: "comment", input: issue, body: "Passed", confirmed: true })
  const count = calls.length
  await mount()
  await paste(slack)
  assert.equal(await source.count(), 0)
  assert.equal(calls.length, count)
  assert.deepEqual(errors, [])
})
