import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("comparison labels identify the visible half and the only remaining version after Home or End", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioVisualDock":"exports.useStudioVisualDock = () => null",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioImageCompare as Compare} from "@/app/studio/_components/CodevalancheStudioImageCompare"
      function chart(label, color){
        const canvas = document.createElement("canvas")
        canvas.width=640
        canvas.height=280
        const ctx = canvas.getContext("2d")
        ctx.fillStyle = color
        ctx.fillRect(0,0,640,280)
        ctx.fillStyle = "#fff"
        ctx.font="32px sans-serif"
        ctx.fillText(label,56,152)
        ctx.fillText(label,376,152)
        return canvas.toDataURL()
      }
      const spec = {beforeUrl:chart("Version 1","#194355"),afterUrl:chart("Version 2","#684023"),
        beforeLabel:"Before",afterLabel:"After",title:"Checkout"}
      createRoot(document.getElementById("root")).render(
        <main className="p-6" dir="rtl"><p>مقارنة الإصدارين</p><Compare spec={spec}/></main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:720,height:540},language:"en",theme:"light",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-compare-"+n+".png",animations:"disabled"})
  }
  const stage = page.getByTestId("studio-image-compare-stage")
  const labels = (index:number) => stage.nth(index).evaluate(el => {
    const rect = el.getBoundingClientRect()
    const cut = rect.left + rect.width * Number(el.getAttribute("aria-valuenow")) / 100
    return Array.from(el.querySelectorAll("span"))
      .filter(node => node.getClientRects().length && node.textContent && getComputedStyle(node).visibility === "visible")
      .map(node => {
        const box = node.getBoundingClientRect()
        return [node.textContent,box.right<=cut ? "left" : box.left>=cut ? "right" : "across"]
      })
  })
  await stage.locator("img").evaluateAll(images => Promise.all(images.map(img => (img as HTMLImageElement).decode())))
  await shot(1)
  const half = await labels(0)
  await stage.press("End")
  await shot(2)
  const before = await labels(0)
  await page.getByRole("button",{name:"Fullscreen"}).press("Enter")
  const large = page.getByRole("dialog").getByRole("slider")
  await large.press("Home")
  await shot(3)
  const after = await labels(1)
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({state:"detached"})
  await shot(4)
  assert.equal(await stage.getAttribute("aria-valuenow"), "0")
  assert.deepEqual(errors,[])
  assert.deepEqual({half,before,after,returned:await labels(0)},{
    half:[["Before","left"],["After","right"]],
    before:[["Before","left"]],after:[["After","right"]],returned:[["After","right"]],
  })
})
