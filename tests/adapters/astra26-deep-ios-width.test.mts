import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("iPhone shows both dimensions and keeps its three tools reachable before and after changing model",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioIosDevicePane} from "@/app/studio/_components/CodevalancheStudioIosDevicePane"
      import {CodevalancheStudioPaneControls} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      import {IOS_DEVICE_PROFILES} from "@/lib/codevalanche/workspace/workspaceIosDeviceProfiles"
      let profile=IOS_DEVICE_PROFILES[0]
      window.changes=[]
      window.unexpected=[]
      window.fetch=async (url,init={})=>{
        if(String(url)==="/api/codevalanche-desktop/settings"&&(init.method??"GET")==="GET")
          return Response.json({ok:false,error:"settings_unavailable"},{status:503})
        const body=init.body?JSON.parse(init.body):null
        if(!String(url).includes("/ios-preview?")||init.method!=="POST"||!["model","screenshot"].includes(body?.action)){
          window.unexpected.push(String(url));return Response.json({ok:false},{status:405})
        }
        if(body.action==="model"){
          window.changes.push(body.model)
          profile=IOS_DEVICE_PROFILES.find(p=>p.id===body.model)
        }
        const canvas=document.createElement("canvas")
        canvas.width=profile.width;canvas.height=profile.height
        const ctx=canvas.getContext("2d")
        ctx.fillStyle="#eceff1";ctx.fillRect(0,0,canvas.width,canvas.height)
        ctx.fillStyle="#253340";ctx.font="24px sans-serif";ctx.fillText("Atlas demo",32,156)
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
  const selector=page.getByRole("combobox",{name:"iPhone model"})
  const dimensions:{title:string|null,width:number,needed:number,fits:boolean,tools:number}[]=[]
  async function inspect(n:number,width:number){
    await page.setViewportSize({width,height:590})
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-ios-width-"+n+".png",animations:"disabled"})
    dimensions.push(await selector.evaluate(el=>{
      const value=el.querySelector<HTMLElement>('[data-slot="select-value"]')!
      const rect=el.getBoundingClientRect()
      const tools=[...el.parentElement!.querySelectorAll('button:not([role="combobox"])')]
      return {title:value.textContent,width:value.clientWidth,needed:value.scrollWidth,
        fits:value.clientWidth>0&&value.scrollWidth<=value.clientWidth+1&&value.scrollHeight<=value.clientHeight+1
          &&rect.left>=0&&rect.right<=innerWidth,
        tools:tools.filter(b=>{
          const r=b.getBoundingClientRect()
          return r.left>=0&&r.right<=innerWidth&&b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
        }).length}
    }))
  }
  await selector.focus()
  await inspect(1,320)
  await selector.press("ArrowDown")
  await page.getByRole("option",{name:/iPhone 18 Pro Max/}).click()
  await page.getByRole("listbox").waitFor({state:"detached"})
  await selector.filter({hasText:"iPhone 18 Pro Max"}).waitFor()
  await inspect(2,320)
  await inspect(3,368)
  await inspect(4,720)
  t.diagnostic(JSON.stringify(dimensions))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"changes")),["iphone-18-pro-max"])
  assert.match(dimensions[0].title!,/402 × 874/)
  for(const d of dimensions.slice(1))assert.match(d.title!,/440 × 956/)
  assert.deepEqual(dimensions.map(d=>d.tools),[3,3,3,3])
  assert.deepEqual(dimensions.map(d=>d.fits),[true,true,true,true])
})
