import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("keyboard focus identifies conversation context and its compaction threshold before opening the meter", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {ContextWindowMeter} from "@/app/studio/_components/ContextWindowMeter"
      const reading={kind:"retained_context",precision:"exact",source:"provider_reported",
        selectedModelId:"test",connectionId:"sample",activeContextTokens:45000,
        effectiveWindowTokens:100000,autoCompactThresholdTokens:50000}
      createRoot(document.getElementById("root")).render(
        <TooltipProvider delayDuration={0}><main className="flex items-center justify-center gap-6 pt-56">
          <button>Review</button>
          <ContextWindowMeter selectedModelId="test" selectedModelChoice={{connectionId:"sample"}} contextOccupancy={reading}/>
          <ContextWindowMeter selectedModelId="other" selectedModelChoice={{connectionId:"elsewhere"}} contextOccupancy={reading}/>
        </main></TooltipProvider>)
      window.__ready = true
    `,
  })
  const browser = await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:390,height:360}})
  await page.route("**/api/codevalanche-desktop/settings",route=>route.fulfill({json:{ok:true,settings:{}}}))
  const {errors} = await openCodevalancheChromiumBundle(t,script,{page,
    initialCss:await onboardingBrowserCss(),viewport:{width:390,height:360},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/next-chat-context-"+n+".png",animations:"disabled"})
  }
  const meters=page.getByTestId("codevalanche-context-window-meter")
  const popup=page.getByTestId("codevalanche-context-usage-popover")
  const tooltip=page.getByRole("tooltip")
  await page.getByRole("button",{name:"Review"}).press("Tab")
  assert.ok(await meters.first().evaluate(el=>el===document.activeElement))
  await shot(1)
  const first=await tooltip.allTextContents()
  assert.equal(await popup.count(),0)
  await page.keyboard.press("Enter")
  await popup.waitFor()
  await shot(2)
  assert.equal(await page.getByTestId("codevalanche-context-usage-ratio").innerText(),"45.0k / 100k (45%)")
  const threshold=await page.getByTestId("codevalanche-native-auto-compaction").innerText()
  assert.match(threshold,/50\.0k.*5\.0k/)
  await tooltip.waitFor({state:"detached"}) // it fades out as the meter opens
  await page.keyboard.press("Escape")
  await popup.waitFor({state:"detached"})
  assert.ok(await meters.first().evaluate(el=>el===document.activeElement))
  await page.keyboard.press("Tab")
  assert.ok(await meters.last().evaluate(el=>el===document.activeElement))
  await page.waitForFunction(()=>document.querySelectorAll('[role="tooltip"]').length===1) // the first one fades out
  await shot(3)
  const other=await tooltip.allTextContents()
  assert.match(first.join(" " ),/Context window/)
  assert.ok(first.join(" ").includes(threshold))
  assert.match(other.join(" "),/Context window/)
  assert.doesNotMatch(other.join(" "),/(?:45|50|5)(?:\.0)?k|45,000/)
  assert.deepEqual(errors,[])
})
