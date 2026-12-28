import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Shortcuts lets me type a second search immediately after returning from no matches",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheKeyboardShortcutsPanel} from "@/app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel"
      import {TooltipProvider} from "@/components/ui/tooltip"
      window.writes=[]
      window.fetch=async (url,init)=>{
        const method=init?.method??url?.method??"GET"
        if(method==="GET" && String(url?.url??url).endsWith("/api/codevalanche-desktop/settings"))return Response.json({})
        window.writes.push(method+" "+url)
        throw Error("Unexpected request")
      }
      createRoot(document.getElementById("root")).render(<TooltipProvider><CodevalancheKeyboardShortcutsPanel/></TooltipProvider>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    viewport:{width:720,height:540},language:"en",theme:"light",initialCss:await onboardingBrowserCss(),
  })
  const shot=async (step:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-shortcuts-"+step+".png",animations:"disabled"})
  }
  const field=page.getByTestId("codevalanche-keyboard-shortcuts-panel").locator("input[type=search]")
  const back=page.getByRole("button",{name:"Back",exact:true})
  await field.fill("missing-control-812")
  await back.waitFor()
  await page.keyboard.press("Tab")
  assert.equal(await back.evaluate(el=>document.activeElement===el),true)
  await shot(1)
  await page.keyboard.press("Enter")
  await back.waitFor({state:"detached"})
  await shot(2)
  const focused=await field.evaluate(el=>document.activeElement===el)
  await page.keyboard.type("chat")
  await shot(3)
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"writes")),[])
  assert.deepEqual({focused,value:await field.inputValue(),empty:await back.isVisible()},{focused:true,value:"chat",empty:false})
})
