import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("image zoom keeps both controls and keyboard focus at the two limits", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPdfPreview": "module.exports={}",
    },
    entry: `
      import { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioChatAttachmentPreviewDialog as Preview } from "@/app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog"
      const chart = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="white"/><text x="24" y="35" font-family="sans-serif" fill="#263544">Orders per month</text><path d="M24 50V152H296" fill="none" stroke="#738191"/><path d="M25 136L70 106L115 116L160 64L205 94L250 69L295 52" stroke="#116B6A" stroke-width="3" fill="none"/></svg>'
      const attachment = {kind: "image", fileName: "orders.svg", mimeType: "image/svg+xml",
        previewUrl: "data:image/svg+xml," + encodeURIComponent(chart)}
      window.steps = []
      function Fixture() {
        const [zoom, setZoom] = useState(1.75)
        const [open, setOpen] = useState(true)
        return open ? <Preview attachment={attachment} zoom={zoom} zoomPercent={zoom * 100}
          onAdjustZoom={step => { window.steps.push(step); setZoom(value => value + step) }}
          onClose={() => setOpen(false)} /> : null
      }
      createRoot(document.getElementById("root")).render(<Fixture />)
      window.__ready = true
    `,
  }), { viewport: { width: 960, height: 680 }, initialCss: await onboardingBrowserCss(), language: "en", theme: "light" })
  const plus = page.getByRole("button", { name: "Zoom in", exact: true })
  const minus = page.getByRole("button", { name: "Zoom out", exact: true })
  const controls = page.locator("output").locator("..").locator("button")
  const centers = () => controls.evaluateAll(buttons => buttons.map(button => {
    const rect = button.getBoundingClientRect()
    return Math.round(rect.x + rect.width / 2)
  }))
  const atLimit = async () => {
    const positions = await centers()
    const kept = await controls.evaluateAll(buttons => buttons.some(b =>
      b === document.activeElement && b.getAttribute("aria-disabled") === "true"))
    if (kept) await page.keyboard.press("Enter")
    return { positions, kept }
  }
  await page.locator("img").evaluate(image => (image as HTMLImageElement).decode())
  await plus.focus()
  const start = await centers()
  assert.equal(start.length, 2)
  if (shotsFolder) await page.screenshot({ animations: "disabled", path: shotsFolder + "/zoom-1.png" })
  await plus.press("Enter")
  await page.getByText("200%", { exact: true }).waitFor()
  const maximum = await atLimit()
  if (shotsFolder) await page.screenshot({ animations: "disabled", path: shotsFolder + "/zoom-2.png" })
  for (const percent of [175, 150, 125, 100, 75, 50]) {
    await minus.press("Space")
    await page.getByText(percent + "%", { exact: true }).waitFor()
  }
  const minimum = await atLimit()
  if (shotsFolder) await page.screenshot({ animations: "disabled", path: shotsFolder + "/zoom-3.png" })
  await plus.press("Enter")
  await page.getByText("75%", { exact: true }).waitFor()
  await page.keyboard.press("Escape")
  await page.locator("output").waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate(() => (window as any).steps), [0.25, ...Array(6).fill(-0.25), 0.25])
  assert.deepEqual(errors, [])
  assert.deepEqual([maximum, minimum], [{ positions: start, kept: true }, { positions: start, kept: true }])
})
