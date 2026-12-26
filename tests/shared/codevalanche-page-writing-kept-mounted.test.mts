import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"

const PAGE = "4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f"
const origin = "http://codevalanche-component.test"
const source = (title: string) => `<!doctype html><html><body><h1>${title}</h1><p>Total: 1200</p></body></html>`

async function openPage(t: TestContext) {
  const opened = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioPageComments } from "@/app/studio/_components/CodevalancheStudioPageComments"
      const root = createRoot(document.getElementById("root"))
      window.show = (version, source, latest = true) => root.render(<div style={{ height: "700px", display: "flex", flexDirection: "column" }}>
        <CodevalancheStudioPageComments workspaceId="ws1" conversationId="chat-1" latest={latest} refreshKey={0}
          document={{ pageId: "${PAGE}", title: "Report", source, version, latestVersion: 2, versions: [{ version: 1 }, { version: 2 }] }}
          send={async () => ({ accepted: true })} onOpenPageLink={() => {}} /></div>)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }), { origin })
  const { page } = opened
  page.setDefaultTimeout(10000)
  const requests: any[] = []
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.route(`${origin}/api/codevalanche/workspaces/ws1/artifacts**`, route => {
    if (route.request().method() === "POST") requests.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true, threads: [] } })
  })
  const show = (version: number, title: string, latest = true) =>
    page.evaluate(([v, s, l]) => (window as any).show(v, s, l), [version, source(title), latest] as const)
  await show(1, "First")
  const frame = page.getByTestId("artifact-html").contentFrame()
  await frame.getByText("Total: 1200").waitFor()
  return { ...opened, show, frame, requests }
}

test("a comment being written stays when the agent publishes a new version, and keeps the version it was picked on", async t => {
  const { page, errors, show, frame, requests } = await openPage(t)
  await page.getByTestId("page-comment-toggle").click()
  await frame.getByText("Total: 1200").click()
  const box = page.getByTestId("page-comment-box").getByRole("textbox")
  await box.fill("Add the VAT here")
  await show(2, "Second")
  await page.getByTestId("artifact-html").last().contentFrame().getByText("Second").waitFor()
  await settled(page)
  assert.equal(await page.getByTestId("page-comment-box").count(), 1, "the box is still open")
  assert.equal(await box.inputValue(), "Add the VAT here")
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/artifacts"))
  await box.press("Control+Enter")
  await posted
  assert.equal(requests[0]?.request.text, "Add the VAT here")
  assert.equal(requests[0]?.request.anchor.version, 1)
  assert.deepEqual(errors, [])
})

test("looking at an older version still closes the comment box: comments are written only on the newest", async t => {
  const { page, show, frame } = await openPage(t)
  await page.getByTestId("page-comment-toggle").click()
  await frame.getByText("Total: 1200").click()
  await page.getByTestId("page-comment-box").getByRole("textbox").fill("Draft")
  await show(2, "Old", false)
  await page.getByTestId("page-comment-box").waitFor({ state: "detached" })
})
