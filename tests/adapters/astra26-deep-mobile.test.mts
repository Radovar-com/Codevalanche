import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Android Type keeps later edits and accepts only one Enter while the previous input is pending", async t => {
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
          canvas.width=140;canvas.height=220
          const ctx=canvas.getContext("2d")
          ctx.fillStyle="#eceff1";ctx.fillRect(0,0,140,220)
          ctx.fillStyle="#253340";ctx.fillText("Demo screen",30,90)
          const dataBase64=canvas.toDataURL().split(",")[1]
          queueMicrotask(()=>this.onmessage?.({data:JSON.stringify({width:140,height:220,sequence:1,dataBase64})}))
        }
        close(){}
      }
      window.fetch=async (url,init={})=>{
        const body=init.body?JSON.parse(init.body):null
        if(String(url).includes("/android-device?")){
          if(init.method==="GET")return Response.json({ok:true,status:{phase:"running",agentUsing:false,agentSeq:0,mobileProject:false,
            device:"Demo phone",imageId:"system-images;android-35;google_apis;x86_64"}})
          if(body?.action==="input"&&body.input.action==="type"){
            window.attempts.push(body.input.text)
            const ok=await new Promise(resolve=>window.pending.push(resolve))
            return Response.json(ok?{ok:true,result:{}}:{ok:false,code:"transport"},{status:ok?200:409})
          }
        }
        window.unexpected.push(String(url))
        return Response.json({ok:false},{status:405})
      }
      function Host(){
        const [project,setProject]=React.useState("atlas")
        window.chooseProject=setProject
        return <div style={{display:"flex",flexDirection:"column",width:320,height:630}}>
          <CodevalancheStudioAndroidDevicePanel key={project+":demo"} workspaceId={project} conversationId="demo"
            controls={<CodevalancheStudioPaneControls kind="android" name="Android" maximized={false} onClose={()=>{}} onToggleMaximized={()=>{}}/>}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:340,height:650},
  })
  const field=page.getByRole("textbox",{name:"Text to type on the device"})
  async function shot(n:number){
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-mobile-"+n+".png",animations:"disabled"})
  }
  async function reply(ok:boolean){
    await page.evaluate(value=>Reflect.get(window,"pending").splice(0).forEach((finish:(x:boolean)=>void)=>finish(value)),ok)
    await settled(page)
  }
  await page.getByTestId("android-device-screen").waitFor()
  await field.fill("First message")
  await page.keyboard.press("Enter")
  await page.waitForFunction(()=>Reflect.get(window,"pending").length===1)
  await page.keyboard.press("Enter")
  await field.fill("Next draft")
  await shot(1)
  await reply(true)
  await shot(2)
  const later=await field.inputValue()
  await field.fill("Keep on refusal")
  await page.keyboard.press("Enter")
  await reply(false)
  const refusal=page.getByText("The connection to the Android device was interrupted.",{exact:true})
  await refusal.waitFor()
  await shot(3)
  const kept=await field.inputValue()
  await field.press("Enter")
  await reply(true)
  await shot(4)
  const retried=await field.inputValue()
  assert.equal(await refusal.count(),0)
  await field.fill("From Atlas")
  await field.press("Enter")
  const old=await field.elementHandle()
  await page.evaluate(()=>Reflect.get(window,"chooseProject")("brook"))
  await page.waitForFunction(el=>!el!.isConnected,old)
  await field.waitFor()
  await field.fill("Brook draft")
  await reply(true)
  await shot(5)
  const next=await field.inputValue()
  const attempts=await page.evaluate(()=>Reflect.get(window,"attempts"))
  t.diagnostic(JSON.stringify({later,kept,retried,next,attempts}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.deepEqual({later,kept,retried,next,attempts},{
    later:"Next draft",kept:"Keep on refusal",retried:"",next:"Brook draft",
    attempts:["First message","Keep on refusal","Keep on refusal","From Atlas"],
  })
})
