import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"

const PAGE = "4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f"
const origin = "http://codevalanche-component.test"
const source = (title: string) => `<!doctype html><html><body><h1 data-cv-anchor="title">${title}</h1><figure data-cv-anchor="chart">Total: 1200</figure><p>Notes</p></body></html>`

async function openPage(t: TestContext) {
  const opened = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioPageComments } from "@/app/studio/_components/CodevalancheStudioPageComments"
      const root = createRoot(document.getElementById("root"))
      window.show = (version, source, latest = true) => root.render(<div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
        <CodevalancheStudioPageComments workspaceId="ws1" conversationId="chat-1" latest={latest} refreshKey={0}
          document={{ pageId: "${PAGE}", title: "Report", source, version, latestVersion: 2, versions: [{ version: 1 }, { version: 2 }] }}
          send={async text => {window.sent=text;return { accepted: true }}} onOpenPageLink={() => {}} /></div>)
      window.__ready = true
    `,
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }), { origin, initialCss: await motionRegressionCss() })
  const { page } = opened
  page.setDefaultTimeout(10000)
  const requests: any[] = []
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  const threads: object[] = []
  await page.route(`${origin}/api/codevalanche/workspaces/ws1/artifacts**`, route => {
    if (route.request().method() === "POST") {
      const row = route.request().postDataJSON().request
      requests.push(row)
      if (row.action === "create") threads.push({ id: row.threadId, pageId: PAGE, tag: row.tag, anchor: row.anchor, additionalAnchors: row.additionalAnchors,
        status: "open", resolvedBy: null, sent: null, comments: [{ id: row.commentId, author: "person", text: row.text, at: "2026-12-23T10:00:00.000Z" }] })
    }
    return route.fulfill({ json: { ok: true, pageId: PAGE, threads } })
  })
  const show = (version: number, title: string, latest = true) =>
    page.evaluate(([v, s, l]) => (window as any).show(v, s, l), [version, source(title), latest] as const)
  await show(1, "First")
  const frame = page.getByTestId("artifact-html").contentFrame()
  await frame.getByText("Total: 1200").waitFor()
  return { ...opened, show, frame, requests }
}

test("two elements share one comment, its draft and one explicit send", async t => {
  const { page, errors, frame, requests } = await openPage(t)
  await page.getByTestId("page-comment-toggle").click()
  const heading = frame.getByText("First"), chart = frame.getByText("Total: 1200")
  const box = page.getByTestId("page-comment-box"), input = box.getByRole("textbox")
  const marks = page.getByTestId("page-comment-selection")
  await heading.click()
  await input.fill("Make both blue.")
  await chart.click()
  await marks.nth(1).waitFor({ timeout: 2500 })
  assert.equal(await input.inputValue(), "Make both blue.")
  assert.equal(await box.count(), 1)
  await heading.click()
  await marks.nth(1).waitFor({ state: "detached" })
  await chart.click()
  await marks.first().waitFor({ state: "detached" })
  assert.equal(await input.inputValue(), "Make both blue.")
  await input.press("Control+Enter")
  await chart.click()
  await marks.first().waitFor()
  await heading.click()
  await marks.nth(1).waitFor()
  assert.equal(requests.length, 0)
  await page.getByTestId("page-send-on-add").click()
  await box.getByRole("button", { name: "Add comment" }).click()
  await page.waitForFunction(() => !!(window as any).sent)
  await page.getByTestId("page-thread").first().waitFor()
  const prompt = await page.evaluate(() => (window as any).sent as string)
  assert.equal(requests.filter(row => row.action === "create").length, 1)
  assert.equal(requests[0].anchor.anchorId, "chart")
  assert.equal(requests[0].additionalAnchors[0].anchor.anchorId, "title")
  assert.equal(prompt.split("Make both blue.").length, 2)
  assert.match(prompt, /- anchor: chart[\s\S]*- anchor: title/u)
  await page.getByTestId("page-comment-mark").waitFor()
  await marks.nth(1).waitFor()
  assert.equal(await page.getByTestId("page-comment-mark").count(), 1)
  assert.deepEqual(errors, [])
})
