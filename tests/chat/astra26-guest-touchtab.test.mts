import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"

test("Guest touch can see the inactive tab close target before tapping it without moving the label",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserTabStrip} from "@/app/studio/_components/CodevalancheStudioBrowserTabChrome"
      import {openCodevalancheUserBrowserTab,selectCodevalancheUserBrowserTab,closeCodevalancheUserBrowserTab} from "@/app/studio/_components/codevalancheStudioUserBrowserTabsModel"
      window.fetch=async()=>{throw Error("unexpected request")}
      window.actions=[]
      const initial=["January","February"].reduce((prev,id)=>openCodevalancheUserBrowserTab(prev,
        {url:"https://reports.invalid/"+id},()=>id),{tabs:[],activeTabId:null,version:0})
      function App(){
        const [state,set]=React.useState(initial)
        return <CodevalancheStudioBrowserTabStrip tabs={state.tabs} activeTabId={state.activeTabId}
          onSelectTab={id=>{window.actions.push("select:"+id);set(prev=>selectCodevalancheUserBrowserTab(prev,id))}}
          onCloseTab={id=>{window.actions.push("close:"+id);set(prev=>closeCodevalancheUserBrowserTab(prev,id))}}
          onNewTab={()=>{throw Error("unexpected new tab")}}/>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const options={initialCss:await onboardingBrowserCss(),language:"en",theme:"light" as const,viewport:{width:640,height:144}}
  const desktop=await openCodevalancheChromiumBundle(t,script,options)
  const browser=desktop.page.context().browser()!
  const results=[]
  let shot=0
  for(const mode of ["mouse","keyboard","touch"] as const){
    const fixture=mode==="mouse"?desktop:await openCodevalancheChromiumBundle(t,script,{
      ...options,page:await (await browser.newContext({viewport:options.viewport,hasTouch:mode==="touch"})).newPage(),
    })
    const {page,errors}=fixture
    const chips=page.getByTestId("codevalanche-browser-tab")
    const first=chips.first()
    const label=first.getByRole("button").first()
    const close=first.getByRole("button").last()
    await close.waitFor()
    if(mode!=="touch")await page.mouse.move(600,120)
    async function record(){
      await settled(page)
      shot++
      if(getEnvironment().ASTRA_SHOTS)await page.screenshot({path:getEnvironment().ASTRA_SHOTS+"/next-touchtab-"+shot+".png",animations:"disabled"})
    }
    async function read(){
      return close.evaluate(el=>{
        const chip=el.closest('[data-testid="codevalanche-browser-tab"]')!
        const title=chip.querySelector("button")!
        const box=(node:Element)=>{
          const {x,y,width,height}=node.getBoundingClientRect()
          return {x,y,width,height}
        }
        const rect=box(el)
        const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)
        return {
          noHover:matchMedia("(hover:none)").matches,hover:chip.matches(":hover"),
          focus:el.matches(":focus-visible"),opacity:Number(getComputedStyle(el).opacity),
          hit:el.contains(hit),active:chip.getAttribute("data-active"),name:el.getAttribute("aria-label"),
          layout:{close:rect,label:box(title),chip:box(chip)},
        }
      })
    }
    await record()
    const initial=await read()
    const {x,y,width,height}=initial.layout.close
    const cx=x+width/2,cy=y+height/2
    if(mode==="mouse")await page.mouse.move(cx,cy)
    if(mode==="keyboard"){
      await label.focus()
      await page.keyboard.press("Tab")
    }
    if(mode!=="touch")await record()
    const beforeClose=await read()
    if(mode==="touch")await page.touchscreen.tap(cx,cy)
    else if(mode==="mouse")await page.mouse.click(cx,cy)
    else await page.keyboard.press("Enter")
    await record()
    const ring=mode!=="keyboard" ? null : await chips.first().evaluate(node=>{
      const label=node.querySelector("button")!
      const track=node.parentElement!
      const style=getComputedStyle(label)
      // The native button uses a ring with offset, painted as an outer box shadow.
      const shadows=style.boxShadow.split(/,(?![^()]*\))/).filter(part=>!part.includes("inset"))
      const reach=Math.max(0,...shadows.map(part=>parseFloat(part.match(/(-?[\d.]+)px\s*$/)?.[1]??"0")))
      const box=label.getBoundingClientRect()
      const top=track.getBoundingClientRect().top+track.clientTop
      return {keyboard:label.matches(":focus-visible"), reach,
        visible:box.top-reach>=top-0.5 && box.bottom+reach<=top+track.clientHeight+0.5}
    })
    const left=await chips.evaluateAll(nodes=>nodes.map(node=>({
      id:node.querySelector("button")?.dataset.nativeTabId,active:node.getAttribute("data-active"),
    })))
    const actions=await page.evaluate(()=>Reflect.get(window,"actions"))
    results.push({mode,initial,beforeClose,left,actions,errors,ring})
  }
  t.diagnostic(JSON.stringify(results))
  for(const r of results){
    const {mode,initial,beforeClose}=r
    assert.deepEqual(r.errors,[])
    assert.equal(initial.noHover,mode==="touch",mode+" media emulation")
    assert.equal(initial.hover,false)
    assert.equal(initial.focus,false)
    assert.equal(initial.active,"false")
    assert.equal(initial.name,"Close tab: reports.invalid/January")
    assert.ok(initial.hit && beforeClose.hit)
    assert.deepEqual(initial.layout,results[0].initial.layout,mode+" stable across input types")
    assert.deepEqual(beforeClose.layout,initial.layout,mode+" no layout shift")
    const {close,label}=initial.layout
    assert.ok(close.width>0 && close.height>0 && close.x>=label.x+label.width-1)
    assert.deepEqual(r.actions,["close:January"])
    assert.deepEqual(r.left,[{id:"February",active:"true"}])
    if(mode==="keyboard"){
      assert.ok(beforeClose.focus && beforeClose.opacity===1)
      assert.ok(r.ring?.keyboard && r.ring.reach>0 && r.ring.visible,"the next tab has an unclipped focus ring")
    }
    if(mode==="mouse")assert.ok(beforeClose.hover && beforeClose.opacity>=0.7)
    if(mode!=="touch")assert.equal(initial.opacity,0)
    else assert.ok(initial.opacity>=0.7 && beforeClose.opacity>=0.7,"inactive close is visible before the first touch")
  }
})
