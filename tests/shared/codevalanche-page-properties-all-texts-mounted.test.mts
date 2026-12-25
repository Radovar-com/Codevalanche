import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"

// The real page view with its editor and its isolated frame. Only the engine is played here:
// the frame's shell document and the page's comment threads (GET artifacts?pageId&threads=1).
const origin = "http://codevalanche-component.test"
async function openTexts(t: Parameters<typeof openCodevalancheChromiumBundle>[0], cells: number) {
  const source = `<!doctype html><html><body><table><tbody>${Array.from({ length: cells / 5 }, (_, row) =>
    `<tr>${Array.from({ length: 5 }, (_, cell) => `<td>Cell ${row * 5 + cell + 1}</td>`).join("")}</tr>`).join("")}</tbody></table></body></html>`
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioPageComments } from "@/app/studio/_components/CodevalancheStudioPageComments"
      window.show = () => createRoot(document.getElementById("root")).render(
        <div style={{ height: "700px", display: "flex", flexDirection: "column" }}>
          <CodevalancheStudioPageComments workspaceId="shop" conversationId="chat-1" latest refreshKey={0}
            document={{ pageId: "4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f", title: "Prices", source: ${JSON.stringify(source)}, version: 1, latestVersion: 1, versions: [{ version: 1 }] }}
            send={async () => ({ accepted: true })} onOpenPageLink={() => {}} /></div>)
      window.__ready = true
    `,
  }), { origin })
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.route(`${origin}/api/codevalanche/workspaces/shop/artifacts**`, route => route.fulfill({ json: { ok: true, threads: [] } }))
  await page.evaluate("window.show()")
  await page.getByTestId("page-panel-toggle").click()
  await page.getByTestId("page-property").first().waitFor()
  return page
}

test("the texts of a long page are all within reach in Properties", async t => {
  const page = await openTexts(t, 500)
  const fields = page.getByTestId("page-property")
  assert.equal(await fields.count(), 400)
  await page.getByRole("button", { name: "Show more" }).click({ timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="page-property"]').length === 500)
  assert.equal(await fields.last().inputValue(), "Cell 500")
  assert.equal(await page.getByRole("button", { name: "Show more" }).count(), 0)
})

test("a page of ordinary length has nothing more to show", async t => {
  const page = await openTexts(t, 25)
  assert.equal(await page.getByTestId("page-property").count(), 25)
  assert.equal(await page.getByRole("button", { name: "Show more" }).count(), 0)
})
