import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ActivityWindow = typeof window & {
  log:string[]
  report(n:number):Promise<void>
  reads:string[]
}
test("Activity keeps keyboard access as the current project's other tasks disappear and return",async t=>{
  const bundle=await buildCodevalancheChromiumBundle({
    stubsBySpec:{
      "next/navigation":"exports.useRouter=()=>({push:href=>window.log.push(href)});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams()",
    },
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/client-runtime/codevalancheRouteRequest":"exports.requestCodevalancheRoute=(...args)=>window.request(...args);exports.codevalancheRouteFetch=exports.requestCodevalancheRoute",
      "lib/ui/browserTimer":"exports.startVisibleCompletionScheduledBrowserPoll=load=>{window.poll=load;void load();return()=>{}}",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioActivityInbox as Inbox} from "@/app/studio/_components/CodevalancheStudioActivityInbox"
      import {Button} from "@/components/ui/button"
      import {translateCodevalancheStudio as t} from "@/lib/localization/codevalancheStudioLocalization"
      const item=(id,title,question=false,workspaceId="atlas")=>({
        id:"activity-"+id,conversationId:id,conversationTitle:title,workspaceId,workspaceName:"Atlas",
        href:"/studio?"+new URLSearchParams({workspaceId,conversationId:id}),status:question?"needs_attention":"error",
        ...(question?{waitingFor:"input"}:{}),unread:true,runId:"run-"+id,driverRunId:null,
        occurredAt:"2026-12-26T10:00:00Z",lastActivityId:"activity-"+id,title,detail:""
      })
      const a=item("a","Release checklist for the new multilingual checkout — North",true)
      const b=item("b","Release checklist for the new multilingual checkout — South",true)
      const c=item("c","Build preview")
      const ignored=[item("current","Current thread",true),item("outside","Other project",true,"lumen"),
        {...item("seen","Old failure"),unread:false},{...item("mismatch","Bad destination",true),href:c.href}]
      const d=item("d","InternationalReleaseChecklistReviewNorthBranch",true)
      const e=item("e","Review the translated checkout before the release. ".repeat(8)+"Final paragraph.",true)
      const reports=[[c,b,a,c],[c,b],[],[b],[c,e,d],[b]]
      let index=0
      window.log=[]
      window.reads=[]
      window.report=n=>{index=n;return window.poll()}
      window.request=async(url,init)=>{
        const u=new URL(url,location.href)
        const method=init?.method??"GET"
        window.reads.push(method+" "+u.pathname)
        if(method!=="GET"||u.pathname!=="/api/codevalanche/activity-inbox"||u.searchParams.get("scope")!=="other-conversations") throw Error("Unexpected request")
        const items=[...ignored,...reports[index]]
        return Response.json({ok:true,truncated:false,generatedAt:"2026-12-26T10:00:00Z",items,unreadCount:items.filter(i=>i.unread).length})
      }
      window.fetch=window.request
      function Fixture(){
        const panel=React.useRef(null)
        return <main className="mx-auto p-3" style={{maxWidth:360}}>
          <header className="flex items-center justify-between"><h2>{t("studio.core.activity")}</h2>
            <Button type="button" ref={panel} data-testid="focus-return" variant="outline" size="sm">{t("studio.activity.inbox.panelSections")}</Button></header>
          <Inbox open currentWorkspaceId="atlas" currentConversationId="current" emptyListFocusRef={panel}
            onClose={()=>window.log.push("close")} />
        </main>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,bundle,{
    initialCss:await onboardingBrowserCss(),viewport:{width:420,height:340},theme:"light",language:"en",direction:"ltr",
  })
  page.setDefaultTimeout(6000)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/activity-tour-"+n+".png",animations:"disabled"})
  }
  const rows=page.locator("button[data-inbox-conversation]")
  const keys=()=>rows.evaluateAll(nodes=>nodes.map(b=>b.getAttribute("data-inbox-conversation")))
  const poll=(index:number)=>page.evaluate(n=>(window as ActivityWindow).report(n),index)
  const focus=()=>page.evaluate(()=>document.activeElement?.getAttribute("data-inbox-conversation") ?? document.activeElement?.getAttribute("data-testid"))
  const visibleEnd=async(id:string,suffix:string)=>page.locator('[data-inbox-conversation="'+id+'"] [data-slot="activity-label"]').evaluate((node,suffix)=>{
    const text=node.firstChild!
    if(!text.textContent?.endsWith(suffix)) return false
    const end=document.createRange()
    end.setStart(text,text.textContent.length-suffix.length)
    end.setEnd(text,text.textContent.length)
    const box=node.getBoundingClientRect()
    const pieces=[...end.getClientRects()]
    return node.scrollWidth<=node.clientWidth+1 && node.scrollHeight<=node.clientHeight+1 && pieces.length>0 &&
      pieces.every(r=>r.width>0 && r.left>=box.left-1 && r.right<=box.right+1 && r.top>=box.top-1 && r.bottom<=box.bottom+1)
  },suffix)
  await rows.nth(2).waitFor()
  assert.deepEqual(await keys(),["a","b","c"])
  assert.match((await rows.nth(0).getAttribute("aria-label"))!,/North — Waiting for your answer/)
  assert.match((await rows.nth(1).getAttribute("aria-label"))!,/South — Waiting for your answer/)
  assert.match((await rows.nth(2).getAttribute("aria-label"))!,/Build preview — Failed/)
  await page.getByTestId("focus-return").focus()
  await page.keyboard.press("Tab")
  assert.equal(await focus(),"a")
  await shot(1)
  const north=await visibleEnd("a","North"), south=await visibleEnd("b","South")
  t.diagnostic("Labels clamped in narrow Activity: "+JSON.stringify(await page.locator('[data-slot="activity-label"]').evaluateAll(nodes=>nodes.map(n=>n.scrollHeight>n.clientHeight+1))))
  await poll(1)
  await rows.nth(2).waitFor({state:"detached"})
  assert.deepEqual(await keys(),["b","c"])
  assert.equal(await focus(),"b")
  await shot(2)
  const neighbor=await visibleEnd("b","South")
  await poll(2)
  await rows.first().waitFor({state:"detached"})
  assert.deepEqual(await keys(),[])
  assert.equal(await focus(),"focus-return")
  await shot(3)
  await poll(3)
  await rows.first().waitFor()
  assert.deepEqual(await keys(),["b"])
  assert.equal(await focus(),"focus-return")
  await page.keyboard.press("Tab")
  assert.equal(await focus(),"b")
  await shot(4)
  const returned=await visibleEnd("b","South")
  assert.deepEqual(await page.evaluate(()=>(window as ActivityWindow).reads),Array(4).fill("GET /api/codevalanche/activity-inbox"))
  await poll(4)
  await rows.nth(2).waitFor()
  assert.deepEqual(await keys(),["d","e","c"])
  assert.equal(await focus(),"d")
  const unbroken=await visibleEnd("d","NorthBranch")
  await shot(5)
  await page.keyboard.press("Tab")
  assert.equal(await focus(),"e")
  const paragraph=rows.nth(1)
  assert.match((await paragraph.getAttribute("aria-label"))!,/Final paragraph\. — Waiting for your answer$/)
  assert.ok((await paragraph.getAttribute("title"))!.length>400)
  const layout=await rows.evaluateAll(buttons=>{
    const [label,next]=[buttons[1]!.querySelector('[data-slot="activity-label"]')!,buttons[2]!]
    const box=label.getBoundingClientRect(),other=next.getBoundingClientRect()
    return {height:Math.ceil(box.height),nextBottom:other.bottom,visible:other.top>=box.bottom && other.bottom<=innerHeight-4,
      overflow:document.documentElement.scrollWidth>innerWidth+1}
  })
  t.diagnostic("Long Activity title and following row: "+JSON.stringify(layout))
  await shot(6)
  await page.keyboard.press("Tab")
  assert.equal(await focus(),"c")
  await shot(7)
  await poll(5)
  await rows.nth(1).waitFor({state:"detached"})
  assert.deepEqual(await keys(),["b"])
  assert.equal(await focus(),"b")
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(()=>(window as ActivityWindow).log),["/studio?workspaceId=atlas&conversationId=b","close"])
  assert.deepEqual(await page.evaluate(()=>(window as ActivityWindow).reads),Array(6).fill("GET /api/codevalanche/activity-inbox"))
  assert.deepEqual(errors,[])
  assert.equal(layout.visible,true,"A paragraph must not push the next row below the viewport before Tab")
  assert.equal(layout.overflow,false)
  assert.deepEqual({north,south,neighbor,returned,unbroken},{north:true,south:true,neighbor:true,returned:true,unbroken:true})
})
