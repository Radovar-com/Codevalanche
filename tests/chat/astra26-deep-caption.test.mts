import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a long chart filename fits the answer lightbox and Escape returns to the chart", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {"lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantMarkdownImage as Chart} from "@/app/studio/_components/CodevalancheStudioAssistantMarkdownMedia"
      const canvas = document.createElement("canvas")
      canvas.width = 680
      canvas.height = 320
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "#14463b"
      ctx.font = "32px sans-serif"
      ctx.fillText("Monthly orders", 18, 46)
      for (let n=0;n<12;n++) ctx.fillRect(18+54*n,236-13*n,42,50+13*n)
      createRoot(document.getElementById("root")).render(
        <main className="cv-response-body cv-agent-response p-6">
          <Chart src={canvas.toDataURL()} alt="MonthlyOrdersNorthAmericaComparisonAgainstPriorYearFinalSummaryAllCustomerSegmentsIncludingInternationalReturns2026.png" />
        </main>)
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:390,height:540}, language:"en", theme:"light",
  })
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/deep-caption-" + n + ".png",animations:"disabled"})
  }
  const chart = page.getByTestId("studio-assistant-markdown-image").getByRole("button")
  const viewer = page.getByTestId("studio-assistant-markdown-image-lightbox")
  await chart.focus()
  const thumbnailWidth = await chart.locator("img").evaluate(img => img.getBoundingClientRect().width)
  await shot(1)
  await page.keyboard.press("Enter")
  await viewer.locator("img").evaluate(el => (el as HTMLImageElement).decode())
  await viewer.evaluate(dialog => Promise.all(dialog.getAnimations({subtree:true}).map(motion => motion.finished)))
  await shot(2)
  const geometry = await viewer.evaluate(dialog => {
    const frame = dialog.getBoundingClientRect()
    const img = dialog.querySelector("img")!.getBoundingClientRect()
    const text = document.createRange()
    text.selectNodeContents(dialog.querySelector("p")!)
    const caption = text.getBoundingClientRect()
    return {image:img.left >= frame.left && img.right <= frame.right,
      caption:caption.left >= frame.left && caption.right <= frame.right && caption.bottom <= frame.bottom}
  })
  const enlarged = await viewer.evaluate(dialog => {
    const img = dialog.querySelector("img")!.getBoundingClientRect()
    const close = dialog.querySelector("button")!.getBoundingClientRect()
    return {width:img.width, clearOfClose:img.top >= close.bottom || img.right <= close.left || img.left >= close.right}
  })
  await page.keyboard.press("Escape")
  await viewer.waitFor({state:"detached"})
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "button")
  await shot(3)
  assert.equal(await chart.evaluate(el => el === document.activeElement), true)
  assert.deepEqual(errors, [])
  assert.deepEqual(geometry, {image:true, caption:true})
  assert.ok(enlarged.width >= thumbnailWidth, JSON.stringify({thumbnailWidth, enlarged}))
  assert.equal(enlarged.clearOfClose, true)
})
