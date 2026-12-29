import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("iPhone web preview exposes the whole action at the top and passes the tap to that image coordinate",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioIosDevicePane} from "@/app/studio/_components/CodevalancheStudioIosDevicePane"
      import {CodevalancheStudioPaneControls} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      import {IOS_DEVICE_PROFILES} from "@/lib/codevalanche/workspace/workspaceIosDeviceProfiles"
      const profile=IOS_DEVICE_PROFILES[0]
      window.taps=[]
      window.unexpected=[]
      window.fetch=async (url,init={})=>{
        if(String(url)==="/api/codevalanche-desktop/settings"&&(init.method??"GET")==="GET")
          return Response.json({ok:false,error:"settings_unavailable"},{status:503})
        const body=init.body?JSON.parse(init.body):null
        if(!String(url).includes("/ios-preview?")||init.method!=="POST"||!["tap","screenshot"].includes(body?.action)){
          window.unexpected.push(String(url));return Response.json({ok:false},{status:405})
        }
        if(body.action==="tap")window.taps.push(body)
        const canvas=document.createElement("canvas")
        canvas.width=profile.width;canvas.height=profile.height
        const ctx=canvas.getContext("2d")
        ctx.fillStyle="#eceff1";ctx.fillRect(0,0,canvas.width,canvas.height)
        ctx.fillStyle="#164b72";ctx.fillRect(canvas.width/2-55,8,110,34)
        ctx.textAlign="center";ctx.font="bold 20px sans-serif";ctx.fillStyle="white";ctx.fillText("Save",canvas.width/2,32)
        ctx.fillStyle="#253340";ctx.fillText("Atlas settings",canvas.width/2,116)
        return Response.json({ok:true,workspaceId:"atlas",frame:{capturedAt:1,selection:{model:profile.id,theme:"light",orientation:"portrait"},
          width:canvas.width,height:canvas.height,observationId:"demo",image:canvas.toDataURL()}})
      }
      createRoot(document.getElementById("root")).render(<div className="flex h-screen flex-col">
        <CodevalancheStudioIosDevicePane workspaceId="atlas" running
          controls={<CodevalancheStudioPaneControls kind="ios" name="iPhone" maximized={false} onClose={()=>{}} onToggleMaximized={()=>{}}/>}/>
      </div>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:320,height:590},
  })
  const screen=page.getByTestId("ios-preview-stage").getByRole("img")
  const observations: {x:number;y:number;cx:number;blocked:boolean}[]=[]
  await screen.waitFor()
  for(const [index,width] of [375,720].entries()){
    await page.setViewportSize({width,height:width===375?680:1080})
    await screen.evaluate(el=>(el as HTMLImageElement).decode())
    await settled(page)
    const result=await screen.evaluate(el=>{
      const image=el as HTMLImageElement
      const r=image.getBoundingClientRect()
      const x=r.left+r.width/2,y=r.top+25*r.height/image.naturalHeight
      // Decorations may cover pixels even when they ignore pointer events.
      const blocked=Array.from(image.closest("button")!.parentElement!.children).some(other=>{
        if(other.contains(image))return false
        const rect=other.getBoundingClientRect(),css=getComputedStyle(other)
        return rect.left<=x&&rect.right>=x&&rect.top<=y&&rect.bottom>=y&&css.visibility==="visible"
          &&Number(css.opacity)>0&&css.backgroundColor!=="rgba(0, 0, 0, 0)"
      })
      return {x,y,cx:image.naturalWidth/2,blocked}
    })
    observations.push(result)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-ios-"+(index+1)+".png"})
    await page.mouse.click(result.x,result.y)
    await page.waitForFunction(count=>Reflect.get(window,"taps").length>=count,index+1)
  }
  const taps:{x:number,y:number,observationId:string}[]=await page.evaluate(()=>Reflect.get(window,"taps"))
  t.diagnostic(JSON.stringify({observations,taps}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.equal(taps.length,2)
  assert.ok(taps.every((tap,i)=>tap.observationId==="demo"&&Math.abs(tap.x-observations[i].cx)<5&&Math.abs(tap.y-25)<5))
  assert.deepEqual(observations.map(r=>r.blocked),[false,false],"the visible Save target must match the tappable image")
})
