import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type BoardWindow = typeof window & {
  showBoard(name:string):void
  opened:string[]
  writes:string[]
}

let bundle:Promise<string> | undefined
function boardBundle(){
  return bundle ??= buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=exports.CodevalancheStudioProjectIconMark=()=>null;exports.useCodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/CodevalancheStudioPageThumbnail": "exports.PageThumbnail=()=>null;exports.FrameImage=()=>null",
      "app/studio/_components/CodevalancheStudioPublishedBoardCard": "exports.BoardThumbnail=()=>null",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import {automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import { CodevalancheStudioProjectsBoardView as Projects, CodevalancheStudioConversationsBoardView as Tasks } from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import { CodevalancheStudioPagesBoardView as Pages } from "@/app/studio/_components/CodevalancheStudioPagesBoard"
      import { CodevalancheStudioAutomationsBoard as Automations } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { CardButton } from "@/components/ui/card"
      import { Files } from "@/components/ui/icons"
      import { TooltipProvider } from "@/components/ui/tooltip"
      window.opened=[]
      window.writes=[]
      const open = key => window.opened.push(key)
      const now = new Date().toISOString()
      const projects = ["Atlas North","Atlas South","Harbour"].map((name,i)=>({
        id:"p"+i,name,favorite:i===2,conversationCount:3+i,lastActivityAt:now
      }))
      const statusOf = id => ({waiting:id==="p0"?2:0,errors:id==="p1"?1:0,working:id==="p2"})
      const tasks = ["Review translations","Check payment methods","Publish release notes"].map((title,i)=>({
        key:"t"+i,title,updatedAt:now,waiting:i===0,working:i<2,
        card:<CardButton padding="sm" onClick={()=>open("t"+i)}>{title}</CardButton>
      }))
      const pages = ["Review translations","Review translations","Monthly overview"].map((title,i)=>{
        const project=projects[i===1?1:0]
        return {key:"page"+i,kind:"page",workspaceId:project.id,projectName:project.name,title,searchText:title,
          conversationId:null,changedAt:now,page:{pageId:"page"+i,title,latestVersion:1}}
      })
      const items = ["Review translations","Check payment methods","Publish release notes"].map((name,i)=>row(saved({id:"a"+i,name,description:i===1?"Review all active cards":"",modelId:"auto",trigger:{type:"manual"},
          enabled:true,revision:1}),{
                running:false,runningRunId:null,nextRunAt:null,lastRun:i===2?null:ran({automationId:"a"+i,runId:"run-"+i,
          startedAt:now,outcome:i===0?"waiting_review":"success",triggerFired:"manual"})
      }))
      window.fetch = async (url, init) => {
        const method = init?.method ?? url?.method ?? "GET"
        if (method !== "GET") { window.writes.push(method);throw Error("Unexpected write") }
        if (String(url?.url ?? url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        return Response.json({ok:true,items,models:[],runs:[],occurrences:[]})
      }
      const workspace = {id:"p0",name:"Atlas North",rootDir:"/atlas",slug:"atlas",createdAt:now,updatedAt:now}
      function Screen({name}){
        const [view,setView] = React.useState("list")
        if(name==="projects") return <Projects projects={projects} view={view} setView={setView} statusOf={statusOf}
          renderCover={()=>null} renderIcon={p=><span aria-hidden="true">{p.name[0]}</span>}
          onOpen={open} onToggleFavorite={()=>{}} onUnarchive={async()=>false}/>
        if(name==="conversations") return <Tasks conversations={tasks} creating={false} onNew={()=>open("create")} onOpenArchived={()=>open("archive")}/>
        if(name==="pages") return <Pages items={pages} loading={false} unreadProjects={[]} retry={()=>{}}
          renderThumbnail={()=> <Files className="cv-board-page-mark"/>} renderIcon={()=>null} onOpen={item=>open(item.key)}/>
        return <Automations workspaces={[workspace]} selectedWorkspaceId="p0" onClose={()=>{}}/>
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      const root = createRoot(document.getElementById("root"))
      window.showBoard = name => root.render(<TooltipProvider><Screen name={name}/></TooltipProvider>)
      window.__ready = true
    `,
  })
}

for(const [name,rowId,needle,expected,openId] of [
  ["projects","board-project-row","Atlas",2,"p1"],
  ["conversations","board-conversation","payment",1,"t1"],
  ["pages","board-page","translations",2,"page1"],
  ["automations","automation-card","review",2,null],
] as const) test("Board keyboard tour: "+name+" filters, recovers all rows and opens the second entry",async t=>{
  const {page,errors}=await openCodevalancheChromiumBundle(t,await boardBundle(),{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"light",language:"en",direction:"ltr",
  })
  page.setDefaultTimeout(7500)
  await page.evaluate(name=>(window as BoardWindow).showBoard(name),name)
  const board=page.getByTestId("board-"+name)
  const search=board.getByTestId("board-search")
  const rows=board.getByTestId(rowId)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/boards-"+name+"-"+n+".png",animations:"disabled"})
  }
  await rows.nth(2).waitFor()
  await shot(1)
  await search.focus()
  await page.keyboard.type(needle)
  await rows.nth(expected).waitFor({state:"detached"})
  assert.equal(await rows.count(),expected)
  await shot(2)
  await page.keyboard.type("zzzz")
  const clear=board.getByTestId("board-empty").getByRole("button",{name:"Show all"})
  await clear.waitFor()
  assert.equal(await rows.count(),0)
  const tabTo=async(target:typeof clear)=>{
    for(let i=0;i<32;i++){
      await page.keyboard.press("Tab")
      if(await target.evaluate(b=>document.activeElement===b)) return
    }
    assert.fail("Unreachable by Tab: "+String(target))
  }
  await tabTo(clear)
  await shot(3)
  await page.keyboard.press("Enter")
  await rows.nth(2).waitFor()
  assert.equal(await search.inputValue(),"")
  assert.equal(await rows.count(),3)
  assert.equal(await board.getByTestId("board-empty").count(),0)
  t.diagnostic(name+" focus after Show all: "+await page.evaluate(()=>document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName))
  const focused = await search.evaluate(field => field === document.activeElement)
  await shot(5)
  const next = {projects:"Harbour",conversations:"Publish",pages:"Monthly",automations:"Publish"}[name]
  await page.keyboard.type(next)
  await shot(6)
  assert.deepEqual({focused,value:await search.inputValue()},{focused:true,value:next},"Show all returns keyboard input to this board's search")
  assert.equal(await rows.count(),1)
  assert.equal(await board.getByText(new RegExp(next)).first().isVisible(),true)
  await page.keyboard.press("Control+a")
  await page.keyboard.press("Backspace")
  await rows.nth(2).waitFor()
  assert.equal(await search.inputValue(),"")
  assert.equal(await rows.count(),3)
  const target=name==="conversations"?rows.nth(1).getByRole("button"):rows.nth(1)
  await tabTo(target)
  await shot(4)
  await page.keyboard.press("Enter")
  if(name==="automations") await board.getByTestId("automation-page").waitFor()
  else await page.waitForFunction(()=> (window as BoardWindow).opened.length>0)
  assert.deepEqual(await page.evaluate(()=>(window as BoardWindow).opened),openId?[openId]:[])
  assert.deepEqual(await page.evaluate(()=>(window as BoardWindow).writes),[])
  assert.deepEqual(errors,[])
})
