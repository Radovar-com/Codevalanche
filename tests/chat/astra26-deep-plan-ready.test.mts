import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Plan actions wrap inside the conversation column and remain keyboard accessible", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalanchePlanReadyRow} from "@/app/studio/_components/CodevalanchePlanReadyRow"
      import {CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS as column} from "@/app/studio/_components/codevalancheStudioChatPanelShared"
      document.title=""
      createRoot(document.getElementById("root")).render(
        <main className="flex flex-col pt-8">
          <CodevalanchePlanReadyRow onImplement={()=>document.title+="run"} onRefine={()=>document.title+="edit"} onDismiss={()=>document.title+="close"}/>
          <div className={column} id="reference"></div>
        </main>)
      window.__ready = true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:1440,height:198},language:"en",theme:"dark",
  })
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-plan-ready-"+n+".png",animations:"disabled"})
  }
  const row=page.getByTestId("plan-ready-row")
  const fits=[]
  for (const [i,width] of [1440,320,680].entries()){
    await page.setViewportSize({width,height:198})
    const first=row.getByRole("button").first()
    await first.focus()
    await page.keyboard.press("Tab")
    await shot(i+1)
    const a=await row.boundingBox(),b=await page.locator("#reference").boundingBox()
    assert.ok(a&&b)
    const noClip=await row.evaluate(el=>[el,...el.querySelectorAll("span,button")].every(e=>e.scrollWidth<=e.clientWidth+1))
    fits.push(Math.abs(a.x-b.x)<=1&&Math.abs(a.width-b.width)<=1&&noClip)
  }
  await page.keyboard.press("Enter")
  await page.keyboard.press("Tab")
  await page.keyboard.press("Space")
  await row.getByRole("button").first().press("Enter")
  assert.equal(await page.title(),"runcloseedit")
  assert.deepEqual(fits,[true,true,true])
  assert.deepEqual(errors,[])
})
