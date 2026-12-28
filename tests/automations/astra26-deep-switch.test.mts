import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type SwitchFixture = { calls:string[], unexpected:string[], reply(id:string,ok:boolean):void }

test("Automations: repeating Space during a slow toggle does not duplicate that update or block a neighbour", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import {automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const workspace = {id:"north",name:"North",slug:"north",rootDir:"/north",createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z"}
      const items = ["Invoices","Receipts"].map(name=>row(saved({id:name.toLowerCase(),name,modelId:"auto",enabled:true,trigger:{type:"manual"},revision:1})))
      window.calls = []
      window.unexpected = []
      const pending = []
      window.fetch = async (url,init) => {
        const {pathname} = new URL(url,location.href)
        const method = init?.method ?? "GET"
        if(method==="GET") return Response.json({ok:true,models:[],items})
        const item = items.find(row=>pathname.endsWith("/automations/"+row.automation.id))
        if(method!=="PATCH" || !item) {window.unexpected.push(method+" "+pathname);throw Error("Unexpected request")}
        const {workspaceId,workspaceRoot,enabled} = JSON.parse(init.body)
        window.calls.push([workspaceId,workspaceRoot,item.automation.id,enabled].join(":"))
        return new Promise(resolve=>pending.push({automation:item.automation,enabled,resolve}))
      }
      window.reply = (id,ok)=>{
        const index = pending.findIndex(r=>r.automation.id===id)
        if(index<0) throw Error("Missing request "+id)
        const [{automation,enabled,resolve}] = pending.splice(index,1)
        if(!ok) return resolve(Response.json({ok:false,error:"automation_update_refused"},{status:409}))
        automation.enabled = enabled
        automation.revision++
        resolve(Response.json({ok:true,automation}))
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="north" onClose={()=>{}}/>
      </TooltipProvider>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:760},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-switch-"+n+".png",animations:"disabled"})
  }
  const a = page.getByRole("switch",{name:/Invoices/})
  const b = page.getByRole("switch",{name:/Receipts/})
  const error = page.getByText("Could not update the automation.",{exact:true})
  const calls = () => page.evaluate(()=>(window as unknown as SwitchFixture).calls)
  const reply = (id:string,ok=true) => page.evaluate(async ({id,ok})=>{
    ;(window as unknown as SwitchFixture).reply(id,ok)
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  },{id,ok})
  const disableA = "north:/north:invoices:false"
  const disableB = "north:/north:receipts:false"
  await a.press("Space")
  await page.waitForFunction(()=>(window as unknown as SwitchFixture).calls.length===1)
  await shot(1)
  await page.keyboard.press("Space")
  await b.press("Space")
  await page.waitForFunction(entry=>(window as unknown as SwitchFixture).calls.includes(entry),disableB)
  const pending = await calls()
  await reply("receipts")
  await page.getByRole("switch",{name:/Receipts/,checked:false}).waitFor()
  await shot(2)
  assert.equal(await a.getAttribute("aria-checked"),"true")
  await reply("invoices")
  await page.getByRole("switch",{name:/Invoices/,checked:false}).waitFor()
  if(pending.filter(c=>c===disableA).length>1) {
    await reply("invoices",false)
    await error.waitFor()
  }
  await shot(3)
  const wrongFailure = await error.isVisible()
  await a.press("Space")
  await page.waitForFunction(()=>(window as unknown as SwitchFixture).calls.includes("north:/north:invoices:true"))
  await reply("invoices")
  await page.getByRole("switch",{name:/Invoices/,checked:true}).waitFor()
  await shot(4)
  assert.equal(await b.getAttribute("aria-checked"),"false")
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>(window as unknown as SwitchFixture).unexpected),[])
  assert.deepEqual({pending,wrongFailure,calls:await calls()},
    {pending:[disableA,disableB],wrongFailure:false,calls:[disableA,disableB,"north:/north:invoices:true"]})
})
