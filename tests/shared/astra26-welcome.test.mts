import { test } from "node:test"
import assert from "node:assert/strict"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { localizedTexts } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Welcome keeps the legal links clear of the card, including a long sign-in notice", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheWelcomeView} from "@/app/_components/CodevalancheWelcomeView"
      const t = (k, v) => (window.labels[k] || k).replace("{provider}", v?.provider || "")
      createRoot(document.getElementById("root")).render(<CodevalancheWelcomeView studioT={t}
        showGoogle showApple showGithub canSkip startAccountAuth={() => {}}
        welcomeNotice={window.notice} />)
       window.__ready = true
    `,
  })
  const css = await onboardingBrowserCss()
  const browser = await chromium.launch()
  t.after(() => browser.close())
  for (const [locale, width, height, theme, notice] of [
    ["en", 960, 680, "light", ""], ["en", 1280, 720, "dark", ""],
    ["de", 960, 680, "dark", "Bitte überprüfe deine Verbindung und versuche es erneut."],
    ["ar", 960, 680, "light", ""],
  ] as const) await t.test(locale + " " + theme, async () => {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" })
    try {
      await page.addInitScript(data => { Object.assign(window, data) }, { labels: localizedTexts(locale), notice })
      await openCodevalancheChromiumBundle(t, bundle, { page, theme, language: locale, direction: locale === "ar" ? "rtl" : "ltr", initialCss: css })
      const card = page.getByTestId("codevalanche-welcome-window")
      await card.waitFor({ timeout: 5000 })
      const links = page.locator("footer a")
      const gap = await page.locator("footer").evaluate(node => node.getBoundingClientRect().top -
        document.querySelector('[data-testid="codevalanche-welcome-window"]')!.getBoundingClientRect().bottom)
      if (shotsFolder) await page.screenshot({path: shotsFolder + "/welcome-" + locale + width + ".png"})
      assert.ok(gap >= 12, "gap above legal links: " + gap)
      assert.ok((await card.boundingBox())!.y >= 0)
      assert.equal(await links.count(), 3)
      await links.first().focus()
      for (let i = 0; i < 3; i++) {
        if (i) await page.keyboard.press("Tab")
        assert.ok(await links.nth(i).evaluate(a => document.activeElement === a && a.getBoundingClientRect().bottom <= innerHeight))
      }
      if (shotsFolder && locale === "de") await page.screenshot({path: shotsFolder + "/welcome-de-focus.png"})
    } finally { await page.close() }
  })
})
