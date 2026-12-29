import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Android shows the observed API levels before and during use without guessing a device or release",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAndroidDevicePanel} from "@/app/studio/_components/CodevalancheStudioAndroidDevicePanel"
      window.unexpected=[]
      window.EventSource=class extends EventTarget {close(){}}
      const images=[30,31,99].map(api=>({id:"system-images;android-"+api+";google_apis;x86_64",api,abi:"x86_64"}))
      window.fetch=async (url,init={})=>{
        if(init.method==="GET"&&String(url).includes("/android-device?")){
          return Response.json({ok:true,status:{phase:window.phase,agentUsing:false,agentSeq:0,mobileProject:false,sdkRoot:"E:/demo/sdk",images,
            ...(window.phase==="running"?{device:"Demo phone",imageId:images[1].id}:{})}})
        }
        if(init.method==="GET"&&String(url).includes("/api/codevalanche-desktop/settings")){
          return Response.json({ok:false,error:"settings_unavailable"},{status:503})
        }
        window.unexpected.push([String(url),init.method])
        return Response.json({ok:false},{status:405})
      }
      function Host(){
        const [phase,setPhase]=React.useState("idle")
        window.phase=phase
        window.changePhase=setPhase
        return <div className="flex h-screen flex-col">
          <CodevalancheStudioAndroidDevicePanel key={phase} workspaceId="atlas" conversationId="demo"/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:320,height:650},
  })
  const select=page.getByRole("combobox",{name:"Device"})
  const labels:string[][]=[]
  const selected:string[]=[]
  async function shot(n:number){
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-android-api-"+n+".png",animations:"disabled"})
  }
  async function inspect(n:number){
    await select.focus()
    await shot(n)
    selected.push((await select.innerText()).trim())
    await select.press("ArrowDown")
    const options=page.getByRole("option")
    await options.nth(2).waitFor()
    await shot(n+1)
    labels.push((await options.allInnerTexts()).map(v=>v.trim()))
    await page.keyboard.press("Escape")
    await page.getByRole("listbox").waitFor({state:"detached"})
  }
  await page.getByRole("button",{name:"Start device",exact:true}).waitFor()
  await inspect(1)
  await page.evaluate(()=>Reflect.get(window,"changePhase")("running"))
  await page.getByRole("button",{name:"Stop device",exact:true}).waitFor()
  await inspect(3)
  t.diagnostic(JSON.stringify({labels,selected}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  const expected=["Android API 30","Android API 31","Android API 99"]
  assert.deepEqual(labels,[expected,expected])
  assert.deepEqual(selected,[expected[0],expected[1]])
})
