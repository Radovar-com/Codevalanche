import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("returning from a footnote keeps its reference in the keyboard order for a second visit", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {"lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry: `
      import {createRoot} from "react-dom/client"
      import {createCodevalancheStudioAssistantMarkdownComponents} from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      createRoot(document.getElementById("root")).render(
        <main className="cv-agent-response cv-response-body p-6">
          <md.p><md.a href="#summary">Summary</md.a></md.p>
          <md.h2 id="summary">Monthly orders</md.h2>
          <md.p>In June, 94% of orders arrived on time.<sup><md.a href="#cv-m-fn-1" id="cv-m-fnref-1" data-footnote-ref="">1</md.a></sup></md.p>
          <md.p><md.a href="#returns">Returns</md.a></md.p>
          <md.h2 id="returns">Returns</md.h2>
          <md.p>Six items were returned.</md.p>
          <section className="footnotes" data-footnotes="">
            <md.ol><md.li id="cv-m-fn-1">Based on 100 deliveries. <md.a href="#cv-m-fnref-1" data-footnote-backref="" aria-label="Back to reference 1">↩</md.a></md.li></md.ol>
          </section>
        </main>)
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:480,height:480}, language:"en", theme:"light",
  })
  const shot = async (step:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/deep-footnote-" + step + ".png",animations:"disabled"})
  }
  const active = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute("href"))
  await page.getByRole("link",{name:"Summary"}).focus()
  await page.keyboard.press("Tab")
  assert.equal(await active(), "cv-m-fnref-1")
  await shot(1)
  await page.keyboard.press("Enter")
  assert.equal(await active(), "cv-m-fn-1")
  await page.keyboard.press("Tab")
  assert.equal(await active(), "#cv-m-fnref-1")
  await shot(2)
  await page.keyboard.press("Enter")
  assert.equal(await active(), "cv-m-fnref-1")
  await page.keyboard.press("Shift+Tab")
  assert.equal(await active(), "#summary")
  await page.keyboard.press("Tab")
  await shot(3)
  assert.deepEqual(errors, [])
  assert.equal(await active(), "cv-m-fnref-1")
  await page.keyboard.press("Enter")
  assert.equal(await active(), "cv-m-fn-1")
})
