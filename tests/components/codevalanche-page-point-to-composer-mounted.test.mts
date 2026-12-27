// Pages wave 1 (Maintainer, 14 Dec 2026): "Point" on a page. A click on an element puts it
// as a chip beside the main chat composer (the same chip the Browser panel makes); the
// person writes the request there and Send carries the element's place with the words.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"
import { buildCodevalanchePreviewAnnotationTurnPrompt, readCodevalanchePreviewAnnotationTurnPromptDisplay,
  type CodevalanchePreviewAnnotationChip } from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"

const PAGE = "4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f"
const origin = "http://codevalanche-component.test"
const report = '<!doctype html><html><body><h1>Raport lunar</h1><section data-cv-anchor="venituri"><p>Venituri totale: 1200 lei.</p></section></body></html>'

test("a clicked element becomes one composer chip with the page's place; the turn reads back as words and chip", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioPageComments } from "@/app/studio/_components/CodevalancheStudioPageComments"
      import { StudioAnnotationChipsContext } from "@/app/studio/_components/containers/useStudioAnnotationChips"
      import { addCodevalanchePreviewAnnotationChip } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips"
      window.chips = []
      const sink = { get chips() { return window.chips }, notify() {}, add(chip) {
        const result = addCodevalanchePreviewAnnotationChip(window.chips, chip)
        if (!result.added) return { added: false, reason: result.reason }
        window.chips = result.chips
        return { added: true, update: () => true }
      } }
      window.show = () => createRoot(document.getElementById("root")).render(<StudioAnnotationChipsContext.Provider value={sink}>
        <div style={{ height: "700px", display: "flex", flexDirection: "column" }}>
        <CodevalancheStudioPageComments workspaceId="ws1" conversationId="chat-1" latest refreshKey={0}
          document={{ pageId: "${PAGE}", title: "Raport", source: ${JSON.stringify(report)}, version: 2, latestVersion: 2, versions: [{ version: 2 }] }}
          send={async () => ({ accepted: true })} onOpenPageLink={() => {}} /></div>
      </StudioAnnotationChipsContext.Provider>)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin })
  page.setDefaultTimeout(10000)
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.route(`${origin}/api/codevalanche/workspaces/ws1/artifacts**`, route => route.fulfill({ json: { ok: true, threads: [] } }))
  await page.evaluate("window.show()")
  const frame = page.getByTestId("artifact-html").contentFrame()
  await frame.getByText("Venituri totale").waitFor()
  await page.getByTestId("page-tool-point").click()
  await page.getByText("Click something on the page. It goes next to the message box, where you write what to change.").waitFor()
  await frame.getByText("Venituri totale").click()
  await page.getByText('Added next to the message box: p "Venituri totale: 1200 lei."').waitFor()
  // The page only names the element: no comment box opens and nothing is sent.
  assert.equal(await page.getByTestId("page-comment-box").count(), 0)
  await frame.getByText("Venituri totale").click()
  await page.getByText("This element is already next to the message box.").waitFor()
  const chips = await page.evaluate("window.chips") as CodevalanchePreviewAnnotationChip[]
  assert.equal(chips.length, 1)
  assert.equal(chips[0]!.pageUrl, `codevalanche://page/${PAGE}?v=2`)
  assert.equal(chips[0]!.evidence.id, "venituri")
  // The chip carries the element's size, not the zero-size click point (seen as "Size 0 × 0" in 1.1.84.2).
  assert.ok(chips[0]!.evidence.rect.width > 0 && chips[0]!.evidence.rect.height > 0, JSON.stringify(chips[0]!.evidence.rect))
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Pune suma cu verde", chips })
  assert.match(prompt, /^Pune suma cu verde\n\n\[1\] p "Venituri totale: 1200 lei\."\n- url: codevalanche:\/\/page\//u)
  assert.match(prompt, /- selector: .+\n- rect: /u)
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt), 'Pune suma cu verde\n\n[1] p "Venituri totale: 1200 lei."')
  assert.deepEqual(errors, [])
})

test("Point preserves every path step without repeating the selected text and browser fields", () => {
  const selector = "body" + " > div:nth-of-type(12)".repeat(11) + " > p:nth-of-type(3)"
  const chip: CodevalanchePreviewAnnotationChip = {
    label: 'p "Preț 😊"', id: "p", previewKey: "codevalanche-page:" + PAGE,
    pageUrl: "codevalanche://page/" + PAGE + "?v=2", createdAt: "test", source: null,
    evidence: { selector, text: "Preț 😊", tagName: "p", pageRoute: "/", ariaLabel: null, id: "amount", className: null, role: null,
      rect: { left: 1, top: 2, width: 3, height: 4 }, viewport: { width: 100, height: 200, scrollX: 0, scrollY: 0, devicePixelRatio: 1 } },
  }
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Verde", chips: [chip] })
  assert.doesNotMatch(prompt, /- (?:viewport|route|text|element):/u)
  assert.ok(prompt.includes("- nth-of-type: body" + "/div:12".repeat(11) + "/p:3"))
  assert.ok(prompt.includes("- anchor: amount"))
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt), 'Verde\n\n[1] p "Preț 😊"')
  const browser = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Verde", chips: [{ ...chip, pageUrl: "https://example.org" }] })
  assert.ok(browser.includes("- selector: " + selector) && browser.includes("- viewport:"))
})

test("a comment being written stays about its version, says when its place is gone, and names who receives it", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioPageComments } from "@/app/studio/_components/CodevalancheStudioPageComments"
      const page = version => ({ pageId: "${PAGE}", title: "Raport", version, latestVersion: version, versions: [{ version }],
        source: ${JSON.stringify(report)}.replace("Venituri totale: 1200 lei.", version === 1 ? "Venituri totale: 1200 lei." : "Scrie-ne la contact") })
      function App() {
        const [version, set] = React.useState(1); window.version = set
        return <div style={{ height: "700px", display: "flex", flexDirection: "column" }}>
          <CodevalancheStudioPageComments workspaceId="ws1" conversationId="chat-1" latest refreshKey={0} startComment document={page(version)}
            send={async () => ({ accepted: true })} onOpenPageLink={() => {}} /></div>
      }
      window.show = () => createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioArtifactsContext": `exports.useStudioArtifacts=()=>null;exports.useStudioThreadTitle=()=>id=>id==="chat-1"?"Landing page":null;` },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin })
  page.setDefaultTimeout(10000)
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  let created: any = null
  await page.route(`${origin}/api/codevalanche/workspaces/ws1/artifacts**`, route => {
    if (route.request().method() === "POST") created = route.request().postDataJSON().request
    return route.fulfill({ json: { ok: true, pageId: PAGE, threads: created ? [{ id: created.threadId, pageId: PAGE, tag: created.tag, anchor: created.anchor, status: "open", resolvedBy: null, sent: null,
      comments: [{ id: created.commentId, author: "person", text: created.text, at: "2026-12-23T10:00:00.000Z" }] }] : [] } })
  })
  await page.evaluate("window.show()")
  const frame = page.getByTestId("artifact-html").contentFrame()
  await frame.getByText("Venituri totale").click()
  const box = page.getByTestId("page-comment-box"), gone = page.getByText("No longer on this version")
  await box.getByText("Send to agent · Landing page").waitFor()
  await box.getByRole("textbox").fill("Pune suma cu verde")
  assert.equal(await gone.count(), 0)
  await page.evaluate("window.version(2)")
  await frame.getByText("Scrie-ne la contact").waitFor()
  await box.getByText("No longer on this version").waitFor()
  assert.equal(await box.getByRole("textbox").inputValue(), "Pune suma cu verde")
  await box.getByRole("button", { name: "Add comment" }).click()
  await page.getByTestId("page-thread").getByText("No longer on this version").waitFor()
  assert.equal(created.anchor.version, 1)
  assert.equal(created.anchor.elementText, "Venituri totale: 1200 lei.")
  assert.deepEqual(errors, [])
})
