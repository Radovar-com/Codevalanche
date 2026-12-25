import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"

// The real artifacts pane, page view and isolated frame. Only the engine is played here: the frame's shell and
// GET artifacts?pageId (desktop/src-tauri/src/native_route_extensions/artifacts.rs), which may refuse with a 500.
const origin = "http://codevalanche-component.test"
const PAGE = "4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f"

const openPane = async (t: TestContext) => openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioArtifactsProvider } from "@/app/studio/_components/CodevalancheStudioArtifactsContext"
    import { CodevalancheStudioArtifactsPane } from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
    const App = () => <div style={{ height: "700px", display: "flex", flexDirection: "column" }}>
      <CodevalancheStudioArtifactsProvider workspaceId="shop" workspaceRoot="/shop" conversationId="chat-1" visible onOpen={() => {}} onShowInFiles={() => {}}>
        <CodevalancheStudioArtifactsPane controls={null} /></CodevalancheStudioArtifactsProvider></div>
    window.show = () => createRoot(document.getElementById("root")).render(<App />)
    window.__ready = true
  `,
}), { origin })

test("an open page stays on screen when reading its new version fails, and Retry brings the new one", async t => {
  const { page } = await openPane(t)
  page.setDefaultTimeout(15_000)
  let version = 1, failing = false
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.route(`${origin}/api/codevalanche/workspaces/shop/artifacts**`, route => {
    const query = new URL(route.request().url()).searchParams
    if (query.has("threads")) return route.fulfill({ json: { ok: true, threads: [] } })
    if (!query.has("pageId")) return route.fulfill({ json: { ok: true, workspaceId: "shop", documents: [], boards: [], canOpenExternally: false,
      pages: [{ pageId: PAGE, title: "Prices", latestVersion: version }] } })
    if (failing) return route.fulfill({ status: 500, json: { ok: false, code: "projects_io", error: "The project store is busy." } })
    return route.fulfill({ json: { ok: true, workspaceId: "shop", pageId: PAGE, version, draft: null,
      page: { pageId: PAGE, title: "Prices", latestVersion: version, versions: Array.from({ length: version }, (_, index) => ({ version: index + 1 })) },
      source: `<!doctype html><html><body><p>Total ${version}</p></body></html>` } })
  })
  await page.evaluate("window.show()")
  await page.getByRole("button", { name: "Prices" }).click()
  const frame = page.getByTestId("artifact-html").contentFrame()
  await frame.getByText("Total 1").waitFor()
  failing = true
  version = 2
  // The list, read again every few seconds, names the new version; reading that version fails.
  const retry = page.getByRole("button", { name: "Retry" })
  await retry.waitFor()
  assert.equal(await page.getByTestId("artifact-html").count(), 1, "the page already read is kept under the error")
  await frame.getByText("Total 1").waitFor()
  failing = false
  await retry.click()
  await frame.getByText("Total 2").waitFor()
  assert.equal(await retry.count(), 0)
})

// 23 Dec 2026: a damaged page became a row of the list, which until then failed as a whole and changed nothing on screen.
test("an open page and the comment being written on it stay when the list says its file can't be read", async t => {
  const { page } = await openPane(t)
  page.setDefaultTimeout(15_000)
  let damaged = false, damagedReads = 0
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.route(`${origin}/api/codevalanche/workspaces/shop/artifacts**`, route => {
    const query = new URL(route.request().url()).searchParams
    if (query.has("threads")) return route.fulfill({ json: { ok: true, threads: [] } })
    if (!query.has("pageId")) {
      if (damaged) damagedReads++
      return route.fulfill({ json: { ok: true, workspaceId: "shop", documents: [], boards: [], canOpenExternally: false,
        pages: [damaged ? { pageId: PAGE, title: null, damaged: true } : { pageId: PAGE, title: "Prices", latestVersion: 1 }] } })
    }
    return route.fulfill({ json: { ok: true, workspaceId: "shop", pageId: PAGE, version: 1, draft: null,
      page: { pageId: PAGE, title: "Prices", latestVersion: 1, versions: [{ version: 1 }] },
      source: "<!doctype html><html><body><p>Total 1</p></body></html>" } })
  })
  await page.evaluate("window.show()")
  await page.getByRole("button", { name: "Prices" }).click()
  const text = page.getByTestId("artifact-html").contentFrame().getByText("Total 1")
  await text.waitFor()
  await page.getByTestId("page-comment-toggle").click()
  await text.click()
  const box = page.getByTestId("page-comment-box").getByRole("textbox")
  await box.fill("Add the VAT here")
  damaged = true
  // The second read starts only after the answer to the first is on screen.
  while (damagedReads < 2) await page.waitForResponse(response => response.url().includes("includePages"))
  assert.equal(await box.count(), 1, "the open page is kept")
  assert.equal(await box.inputValue(), "Add the VAT here")
})
