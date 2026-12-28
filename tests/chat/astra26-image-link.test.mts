import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a linked answer image takes one Tab and Space enlarges the next unlinked image", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantMarkdownImage} from "@/app/studio/_components/CodevalancheStudioAssistantMarkdownMedia"
      import {createCodevalancheStudioAssistantMarkdownComponents} from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      const md = createCodevalancheStudioAssistantMarkdownComponents({AssistantMarkdownImage: CodevalancheStudioAssistantMarkdownImage})
      function chart(values) {
        const canvas = document.createElement("canvas")
        canvas.width = 224
        canvas.height = 96
        const ctx = canvas.getContext("2d")
        ctx.fillStyle = "#1d7776"
        values.forEach((v, i) => ctx.fillRect(12 + i * 34, 86 - v, 26, v))
        return canvas.toDataURL()
      }
      createRoot(document.getElementById("root")).render(
        <main className="cv-agent-response cv-response-body p-6">
          <md.p><md.a href="#orders"><md.img src={chart([28,39,13,56,48,75])} alt="Orders by month" /></md.a></md.p>
          <md.p><md.img src={chart([52,40,67,44,28,17])} alt="Returns by month" /></md.p>
          <md.h2 data-cv-anchor="orders">Orders</md.h2>
          <md.p>June had the most orders.</md.p>
        </main>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:480,height:550}, language:"en", theme:"light",
  })
  const shot = async (step: number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/image-link-" + step + ".png", animations:"disabled"})
  }
  await page.locator('[data-testid="studio-assistant-markdown-image"][data-state="loaded"]').nth(1).waitFor()
  const link = page.getByRole("link")
  await link.press("Enter")
  assert.equal(await page.getByRole("heading").evaluate(h => h === document.activeElement), true)
  const preview = page.getByTestId("studio-assistant-markdown-image-lightbox")
  assert.equal(await preview.count(), 0)
  await link.focus()
  await shot(1)
  await page.keyboard.press("Tab")
  const focusedImage = await page.evaluate(() => document.activeElement?.querySelector("img")?.alt)
  await shot(2)
  const nested = await link.locator('[role="button"]').count()
  const zoom = await link.locator("img").evaluate(img => getComputedStyle(img).cursor === "zoom-in")
  await page.keyboard.press("Space")
  await shot(3)
  assert.deepEqual(errors, [])
  assert.equal(focusedImage, "Returns by month")
  assert.equal(nested, 0)
  assert.equal(zoom, false)
  await preview.getByAltText("Returns by month").waitFor()
  await page.keyboard.press("Escape")
  await preview.waitFor({state:"detached"})
  assert.deepEqual(errors, [])
})
