import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {buildCodevalancheStudioTeam} from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Threads returns keyboard input after retry and preserves focus if the reader chose the header",async t=>{
  const build=(workspaceId:string)=>buildCodevalancheStudioTeam({workspaceId,overview:{tasks:[],coordinatorConversationId:"coord"},
    view:{waiting:[],waitingConversationIds:["chat-Pay"]},running:[],titles:new Map([["chat-Pay","Pay"]]),coordinatorTitle:"Coordinator"} as never)
  const bundle=await buildCodevalancheChromiumBundle({
    stubsBySpec:{"next/dynamic":"exports.__esModule=true;exports.default=()=>()=>require('react').createElement('p',null,'Project memory')"},
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext":"exports.useCodevalancheStudioTeam=()=>window.source",
      "app/studio/_components/codevalancheStudioCoordinatorContext":"exports.useCodevalancheStudioCoordinator=()=>({workspaceId:window.project,conversationId:'coord'})",
      "app/studio/_components/useCodevalancheAgentLimitReset":"exports.useCodevalancheAgentLimitReset=()=>null",
      "app/studio/_components/CodevalancheStudioSidebarDecisions":"exports.getDecisionRequestRef=()=>null",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioProjectPanel} from "@/app/studio/_components/CodevalancheStudioProjectPanel"
      import {CodevalancheStudioPaneControls} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      window.unexpected=[]
      window.fetch=async input=>{
        const url=String(input?.url??input)
        if(!url.includes("/api/codevalanche-desktop/settings"))window.unexpected.push(url)
        return Response.json({ok:false,error:"settings_unavailable"},{status:503})
      }
      const teams=${JSON.stringify({atlas:build("atlas"),brook:build("brook")})}
      function App(){
        const [project,setProject]=React.useState("atlas")
        const [state,setState]=React.useState("failed")
        window.move=()=>{setProject("brook");setState("failed")}
        window.release=()=>setState("ready")
        window.project=project
        window.source={team:state==="ready"?teams[project]:null,failed:state==="failed",staleSinceMs:null,
          retry:()=>setState("loading")}
        const controls=<CodevalancheStudioPaneControls kind="worker" name="Project" maximized={false} onClose={()=>{}} onToggleMaximized={()=>{}}/>
        return <div className="flex h-screen min-h-0 flex-col overflow-hidden">
          <CodevalancheStudioProjectPanel controls={controls} results={<p>Results for {project}</p>}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,bundle,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:320,height:320},
  })
  page.setDefaultTimeout(7500)
  async function shot(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-team-return-"+n+".png",animations:"disabled"})
  }
  const retry=page.getByTestId("team-unavailable").getByRole("button")
  const search=page.getByTestId("team-search")
  const tab=page.getByTestId("project-panel-tabs").getByRole("tab",{name:/Threads/})
  async function start(){
    await retry.focus()
    await page.keyboard.press("Enter")
    await page.getByTestId("team-loading").waitFor()
  }
  async function finish(){
    await page.evaluate(()=>Reflect.get(window,"release")())
    await search.waitFor()
  }
  await retry.focus()
  await shot(1)
  await start()
  await finish()
  await shot(2)
  const focused=await search.evaluate(node=>document.activeElement===node)
  await page.keyboard.type("Pay")
  await shot(3)
  const query=await search.inputValue()
  const rows=await page.getByTestId("team-list").locator("[data-team-row]").allTextContents()
  const toolbar=await page.getByTestId("team-panel").evaluate(panel=>{
    const bar=panel.firstElementChild!
    return Array.from(bar.querySelectorAll("input,button")).map(el=>{
      const r=el.getBoundingClientRect()
      return {id:el.getAttribute("data-testid"),reachable:r.left>=0 && r.right<=innerWidth+1 &&
        r.top>=0 && r.bottom<=innerHeight+1 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}
    })
  })
  // In another project, a user moving focus during the read must keep it.
  await page.evaluate(()=>Reflect.get(window,"move")())
  await start()
  await tab.focus()
  await finish()
  await shot(4)
  const kept=await tab.evaluate(node=>document.activeElement===node)
  t.diagnostic(JSON.stringify({focused,query,rows,toolbar,kept}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.equal(kept,true)
  assert.ok(toolbar.some(el=>el.id==="team-filter")&&toolbar.every(el=>el.reachable))
  assert.deepEqual({focused,query},{focused:true,query:"Pay"})
  assert.equal(rows.length,1)
  assert.match(rows[0],/Pay/)
})
