import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Android keeps the complete screen and the tap target steady while input is waiting in a stacked pane",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAndroidDevicePanel} from "@/app/studio/_components/CodevalancheStudioAndroidDevicePanel"
      import {CodevalancheStudioPaneControls} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      window.attempts=[]
      window.pending=[]
      window.unexpected=[]
      window.EventSource=class extends EventTarget {
        constructor(){
          super()
          const canvas=document.createElement("canvas")
          canvas.width=540;canvas.height=1080
          const ctx=canvas.getContext("2d")
          ctx.fillStyle="#eceff1";ctx.fillRect(0,0,540,1080)
          ctx.fillStyle="#253340";ctx.font="36px sans-serif";ctx.fillText("Atlas",40,72);ctx.fillRect(50,890,440,108);ctx.fillStyle="white";ctx.fillText("Apply",215,960)
          const dataBase64=canvas.toDataURL().split(",")[1]
          queueMicrotask(()=>this.onmessage?.({data:JSON.stringify({width:540,height:1080,dataBase64})}))
        }
        close(){}
      }
      window.fetch=async (url,init={})=>{
        const body=init.body?JSON.parse(init.body):null
        if(String(url).includes("/android-device?")){
          if(init.method==="GET")return Response.json({ok:true,status:{phase:"running",agentUsing:false,agentSeq:0,mobileProject:false,
            device:"Demo phone",imageId:"system-images;android-35;google_apis;x86_64"}})
          if(body?.action==="input"&&body.input.action==="tap"){
            window.attempts.push(body.input)
            const ok=await new Promise(resolve=>window.pending.push(resolve))
            return Response.json(ok?{ok:true,result:{}}:{ok:false,code:"transport"},{status:ok?200:503})
          }
        }
        window.unexpected.push(String(url))
        return Response.json({ok:false},{status:405})
      }
      function Host(){
        const [project,setProject]=React.useState("atlas")
        window.chooseProject=setProject
        return <div style={{display:"flex",flexDirection:"column",width:375,height:"var(--height, 430px)"}}>
          <CodevalancheStudioAndroidDevicePanel key={project+":demo"} workspaceId={project} conversationId="demo"
            controls={<CodevalancheStudioPaneControls kind="android" name="Android" maximized={false} onClose={()=>{}} onToggleMaximized={()=>{}}/>}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:375,height:860},
  })
  const pane=page.getByTestId("android-device-pane")
  const phone=page.getByTestId("android-device-screen")
  const tab=pane.getByRole("button",{name:/: Tab$/})
  const checks=[]
  await phone.waitFor()
  await phone.evaluate(el=>(el as HTMLImageElement).decode())
  for(const [i,height] of [430,820].entries()){
    await page.evaluate(h=>document.documentElement.style.setProperty("--height",h+"px"),height)
    await pane.evaluate(el=>el.scrollTop=0)
    async function read(step:number){
      await settled(page)
      if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-android-"+(3*i+step)+".png"})
      const image=await phone.boundingBox(),box=await pane.boundingBox()
      assert.ok(image&&box)
      return {image,complete:image.y>=box.y&&image.y+image.height<=box.y+box.height+1}
    }
    await tab.waitFor()
    const before=await read(1)
    // Tap the upper area common to the visible portion in both layouts.
    await page.mouse.click(before.image.x+before.image.width/2,before.image.y+before.image.height/5)
    await tab.waitFor({state:"detached"})
    const pending=await read(2)
    await page.evaluate(()=>Reflect.get(window,"pending").shift()(true))
    await tab.waitFor()
    const after=await read(3)
    checks.push({height,before,pending,after})
  }
  const taps:{x:number,y:number}[]=await page.evaluate(()=>Reflect.get(window,"attempts"))
  t.diagnostic(JSON.stringify({checks,taps}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.equal(taps.length,2)
  assert.ok(taps.every(tap=>Math.abs(tap.x-270)<8&&Math.abs(tap.y-216)<8))
  for(const {before,pending,after} of checks){
    assert.ok(before.complete&&before.image.height>=160)
    assert.deepEqual(pending,before)
    assert.deepEqual(after,before)
  }
})
