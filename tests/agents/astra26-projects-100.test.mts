import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ProjectsWindow = Window & { opened: string[], unexpected: string[] }

test("Projects: ten keyboard-only searches recover all 100 similar names and open exactly the intended IDs", async t => {
  const projects = Array.from({length:100}, (_, i) => ({
    id:"workspace-" + ((i * 37 + 19) % 100),
    name:"Atlas · Mobile reader · Release " + String(i+1).padStart(3,"0"),
    favorite:false, conversationCount:3, lastActivityAt:null,
  }))
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioProjectsBoardView } from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const projects = ` + JSON.stringify(projects) + `
      window.opened = []
      window.unexpected = []
      window.fetch = async (url, init) => {
        const method = init?.method ?? url?.method ?? "GET"
        if (method === "GET" && String(url?.url ?? url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        window.unexpected.push(method + " " + url)
        throw Error("Unexpected request")
      }
      const statusOf = () => ({waiting:0,errors:0,working:false})
      function Fixture(){
        const [view,setView] = React.useState("list")
        return <TooltipProvider><CodevalancheStudioProjectsBoardView projects={projects} view={view} setView={setView}
          onOpen={id => window.opened.push(id)} statusOf={statusOf}
          onToggleFavorite={()=>window.unexpected.push("favorite")}
          onUnarchive={async()=>{window.unexpected.push("unarchive"); return false}}
          renderCover={()=>null} renderIcon={()=> <span aria-hidden="true">A</span>} /></TooltipProvider>
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:960,height:680}, language:"en", direction:"ltr", theme:"light",
  })
  page.setDefaultTimeout(7500)
  const board = page.getByTestId("board-projects")
  const search = board.getByTestId("board-search")
  const rows = board.getByTestId("board-project-row")
  const clear = board.getByTestId("board-empty").getByRole("button",{name:"Show all",exact:true})
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/projects-100-"+n+".png",animations:"disabled"})
  }
  const keys:string[] = []
  const press = async (key:string) => {
    await page.keyboard.press(key)
    keys.push(key)
  }
  const focused = (target:typeof search) => target.evaluate(node => node === document.activeElement)
  const tabTo = async (target:typeof search, reverse=false) => {
    for(let i=0;i<24;i++){
      if (await focused(target)) return
      await press(reverse ? "Shift+Tab" : "Tab")
    }
    assert.fail("Unreachable with keyboard: "+String(target))
  }
  const checkAll = async () => {
    await rows.nth(99).waitFor({state:"attached"})
    assert.equal(await search.inputValue(),"")
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.getAttribute("title")).sort()), projects.map(p => p.name))
  }
  const opened = () => page.evaluate(() => (window as unknown as ProjectsWindow).opened)
  const expected:string[] = []
  const targets = [17,1,99,10,9,90,11,71,55,100]
  await checkAll()
  await shot(1)
  for(const [index,number] of targets.entries()){
    const start = keys.length
    const target = projects[number-1]!
    const query = String(number).padStart(3,"0")
    await tabTo(search,index>0)
    if(index>0) await press("Control+a")
    for(const digit of "999") await press(digit)
    await clear.waitFor()
    assert.equal(await search.inputValue(),"999")
    assert.equal(await rows.count(),0)
    await tabTo(clear)
    if(index===0) await shot(2)
    await press("Enter")
    await checkAll()
    assert.equal(await focused(search),true,"Show all must return focus to search")
    for(const digit of query.slice(0,2)) await press(digit)
    const cohort = projects.filter(p => p.name.includes(query.slice(0,2)))
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.getAttribute("title")).sort()),cohort.map(p=>p.name))
    if(index===0) await shot(3)
    await press(query.slice(-1))
    assert.equal(await search.inputValue(),query)
    assert.equal(await rows.count(),1)
    assert.equal(await rows.getAttribute("title"),target.name)
    await tabTo(rows)
    assert.equal(await rows.evaluate(node => {
      const r=node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
    }),true,"Focused project must be visible")
    if(index===targets.length-1) await shot(4)
    assert.deepEqual(await opened(),expected)
    await press("Enter")
    expected.push(target.id)
    assert.deepEqual(await opened(),expected,"One activation of "+target.name)
    const sequence=keys.slice(start)
    t.diagnostic(JSON.stringify({cycle:index+1,query,id:target.id,steps:sequence.length,sequence}))
  }
  t.diagnostic(JSON.stringify({steps:keys.length,unit:"one keyboard gesture including modifiers",opens:expected.length}))
  assert.equal(new Set(await opened()).size,10)
  assert.deepEqual(await page.evaluate(() => (window as unknown as ProjectsWindow).unexpected),[])
  assert.deepEqual(errors,[])
})
