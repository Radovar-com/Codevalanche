import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("iPhone distinguishes a failed capture from a stopped preview and Retry stays on the active project",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioIosDevicePane} from "@/app/studio/_components/CodevalancheStudioIosDevicePane"
      import {CodevalancheStudioPaneControls} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      import {IOS_DEVICE_PROFILES} from "@/lib/codevalanche/workspace/workspaceIosDeviceProfiles"
      const profile=IOS_DEVICE_PROFILES[0]
      const canvas=document.createElement("canvas")
      canvas.width=profile.width;canvas.height=profile.height
      const ctx=canvas.getContext("2d")
      ctx.fillStyle="#eceff1";ctx.fillRect(0,0,canvas.width,canvas.height)
      ctx.fillStyle="#253340";ctx.font="24px sans-serif";ctx.fillText("Atlas demo",32,156)
      const frame={capturedAt:1,selection:{model:profile.id,theme:"light",orientation:"portrait"},width:canvas.width,height:canvas.height,
        observationId:"demo",image:canvas.toDataURL()}
      window.captures=[]
      window.unexpected=[]
      window.fetch=async (url,init={})=>{
        if(String(url)==="/api/codevalanche-desktop/settings"&&(init.method??"GET")==="GET")
          return Response.json({ok:false,error:"settings_unavailable"},{status:503})
        const project=new URL(String(url),"http://studio.local").searchParams.get("expectedWorkspaceId")
        if(!String(url).includes("/ios-preview?")||init.method!=="POST"||JSON.parse(init.body).action!=="screenshot"){
          window.unexpected.push(String(url));return Response.json({ok:false},{status:405})
        }
        window.captures.push(project)
        if(project==="atlas"&&window.allow)return Response.json({ok:true,workspaceId:project,frame})
        return Response.json({ok:false,error:"ios_preview_unavailable"},{status:503})
      }
      function Host(){
        const [project,setProject]=React.useState("atlas")
        const [running,setRunning]=React.useState(false)
        window.chooseProject=setProject
        window.setRunning=setRunning
        return <div style={{display:"flex",flexDirection:"column",width:320,height:590}}>
          <CodevalancheStudioIosDevicePane workspaceId={project} running={running}
            controls={<CodevalancheStudioPaneControls kind="ios" name="iPhone" maximized={false} onClose={()=>{}} onToggleMaximized={()=>{}}/>}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:340,height:610},
  })
  const stage=page.getByTestId("ios-preview-stage")
  const stopped=stage.getByText("Start your project’s web preview to see it here.",{exact:true})
  const retry=stage.getByRole("button",{name:"Retry",exact:true})
  const field=page.getByRole("textbox",{name:"Type into the focused field"})
  const observed:boolean[][]=[]
  async function shot(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-ios-"+n+".png",animations:"disabled"})
    observed.push([await stopped.isVisible(),await retry.isVisible(),await field.isVisible()])
  }
  await stopped.waitFor()
  await shot(1)
  await page.evaluate(()=>Reflect.get(window,"setRunning")(true))
  await retry.waitFor()
  await shot(2)
  await page.evaluate(()=>Reflect.set(window,"allow",true))
  await retry.press("Enter")
  await field.waitFor()
  await field.fill("Atlas only")
  await shot(3)
  await page.evaluate(()=>Reflect.get(window,"chooseProject")("brook"))
  await retry.waitFor()
  await shot(4)
  await page.evaluate(()=>Reflect.get(window,"setRunning")(false))
  await retry.waitFor({state:"detached"})
  await stopped.waitFor()
  await shot(5)
  const captures:string[]=await page.evaluate(()=>Reflect.get(window,"captures"))
  t.diagnostic(JSON.stringify({captures,observed}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.deepEqual([...new Set(captures)],["atlas","brook"])
  assert.ok(captures.filter(p=>p==="atlas").length>=2)
  assert.deepEqual(observed,[
    [true,false,false],[false,true,false],[false,false,true],[false,true,false],[true,false,false],
  ])
})
