import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ProjectsWindow = Window & { opened: string[], unexpected: string[] }

test("Projects: Down reaches Show all or the matching project without opening it", async t => {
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
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/projects-down-"+n+".png",animations:"disabled"})
  }
  await rows.nth(99).waitFor({state:"attached"})
  await page.keyboard.press("Tab")
  const focused = (target:typeof search) => target.evaluate(node => node === document.activeElement)
  assert.ok(await focused(search))
  await page.keyboard.type("999")
  await clear.waitFor()
  await shot(1)
  await page.keyboard.press("Escape")
  const afterEscape = await search.inputValue()
  t.diagnostic(JSON.stringify({afterEscape,focus:await focused(search),rows:await rows.count()}))
  if (afterEscape === "") await page.keyboard.type("999")
  await clear.waitFor()
  await page.keyboard.press("ArrowDown")
  const onClear = await focused(clear)
  await shot(2)
  assert.equal(await search.inputValue(),"999")
  if (!onClear) {
    // Record the existing route so both paths can be seen even before the change.
    let tabs = 0
    while (tabs < 12 && !(await focused(clear))) {
      await page.keyboard.press("Tab")
      tabs++
    }
    t.diagnostic("Additional Tabs to Show all: "+tabs)
  }
  assert.ok(await focused(clear))
  await page.keyboard.press("Enter")
  await rows.nth(99).waitFor({state:"attached"})
  assert.equal(await search.inputValue(),"")
  assert.ok(await focused(search))
  await page.keyboard.type("100")
  assert.equal(await rows.count(),1)
  await page.keyboard.press("Shift+ArrowDown")
  assert.ok(await focused(search))
  await page.keyboard.press("ArrowDown")
  const onMatch = await focused(rows)
  await shot(3)
  assert.equal(await search.inputValue(),"100")
  assert.equal(await rows.getAttribute("title"),projects[99]!.name)
  assert.deepEqual(await page.evaluate(() => (window as unknown as ProjectsWindow).opened),[])
  assert.deepEqual({onClear,onMatch},{onClear:true,onMatch:true})
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as unknown as ProjectsWindow).opened),[projects[99]!.id])
  assert.deepEqual(await page.evaluate(() => (window as unknown as ProjectsWindow).unexpected),[])
  assert.deepEqual(errors,[])
})
