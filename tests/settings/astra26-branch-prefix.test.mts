import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { localizedTexts } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Git settings keep the slash at the right of a branch prefix, from placeholder to a single blur save", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": `
        exports.translateCodevalancheSettings = key => window.settingsCopy[key] ?? key
      `,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheDesktopSettingsGitCard} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection"
      import {createDefaultCodevalancheDesktopGitSettings} from "@/lib/desktop/settings/terminalAndSourceControlSettings"
      window.writes = []
      function Fixture() {
        const [settings, save] = React.useState(createDefaultCodevalancheDesktopGitSettings)
        return <TooltipProvider><main dir={window.fixtureDirection} className="p-6">
          <CodevalancheDesktopSettingsGitCard disabled={false} settings={settings} onChange={next => {
            window.writes.push(next.branchPrefix)
            save(next)
          }}/>
        </main></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const css = await onboardingBrowserCss()
  const browser = await chromium.launch({headless:true})
  t.after(() => browser.close())
  for (const [language,direction,theme] of [
    ["en","ltr","light"], ["en","rtl","dark"], ["ar","rtl","dark"],
  ] as const) await t.test(language + " " + direction, async sub => {
    const page = await browser.newPage({locale:language, viewport:{width:960,height:680}, reducedMotion:"reduce"})
    try {
      page.setDefaultTimeout(5000)
      const copy = localizedTexts(language + "Settings")
      // The locale runtime owns <html dir>. Keep mirrored English on the fixture itself.
      await page.addInitScript(({copy,direction}) => {
        Reflect.set(window, "settingsCopy", copy)
        Reflect.set(window, "fixtureDirection", direction)
      }, {copy,direction})
      const unexpected:string[] = []
      // The bundle helper installs its own local document and asset routes last.
      await page.route("**/*", route => {
        const request = route.request()
        if (request.method() === "GET" && request.url() === "http://codevalanche-component.test/api/codevalanche-desktop/settings") {
          return route.fulfill({status:200, json:{ok:true, settings:{uiLocale:language,timeFormat:"system"}, writable:false}})
        }
        unexpected.push(request.method() + " " + request.url())
        return route.abort("blockedbyclient")
      })
      const {errors} = await openCodevalancheChromiumBundle(sub, script, {page, initialCss:css, language, direction, theme})
      const prefix = page.getByTestId("git-setting-branchPrefix")
      const value = "codevalanche/"
      const writes = () => page.evaluate(() => Reflect.get(window,"writes") as string[])
      const shot = async (step:number) => {
        if (shotsFolder) await page.screenshot({
          path:shotsFolder + "/branch-prefix-" + language + "-" + direction + "-" + step + ".png",
        })
      }
      await prefix.waitFor()
      assert.equal(await prefix.getAttribute("aria-label"),copy["settings.git.branchPrefixLabel"])
      assert.equal(await prefix.getAttribute("placeholder"),value)
      assert.equal(await prefix.inputValue(),"")
      const initial = await prefix.evaluate(el => ({
        card:getComputedStyle(el.closest('[data-testid="git-settings-card"]')!).direction,
        hint:getComputedStyle(el,"::placeholder").direction,
      }))
      await shot(1)
      await prefix.focus()
      await page.keyboard.type(value)
      assert.equal(await prefix.inputValue(),value)
      assert.deepEqual(await writes(),[], "typing alone must not save")
      const typed = await prefix.evaluate(el => getComputedStyle(el).direction)
      await shot(2)
      await page.keyboard.press("Tab")
      assert.ok(await prefix.evaluate(el => el !== document.activeElement))
      assert.deepEqual(await writes(),[value], "the Git card emits the exact prefix only once")
      assert.equal(await prefix.inputValue(),value)
      await shot(3)

      // Click both physical ends of the field. The logical end must be at
      // the right even when the complete settings row flows right to left.
      const bounds = await prefix.boundingBox()
      assert.ok(bounds)
      const caret = async (x:number) => {
        await page.mouse.click(bounds.x+x,bounds.y+bounds.height/2)
        return prefix.evaluate(el => (el as HTMLInputElement).selectionStart)
      }
      const left = await caret(6)
      const right = await caret(bounds.width-6)
      await page.keyboard.press("Tab")
      assert.deepEqual(await writes(),[value], "leaving an unchanged field must not write it again")
      assert.deepEqual(unexpected,[])
      assert.deepEqual(errors,[])
      const actual = {...initial,typed,left,right}
      sub.diagnostic(JSON.stringify({language,direction,...actual,writes:await writes()}))
      assert.deepEqual(actual,{card:direction,hint:"ltr",typed:"ltr",left:0,right:value.length})
    } finally { await page.close() }
  })
})
