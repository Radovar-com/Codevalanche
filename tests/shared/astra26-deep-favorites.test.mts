import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ProjectsWindow = Window & { opened: string[], unexpected: string[], changes: string[], publish():void }

test("Favorites: keyboard removal retains a visible destination and a late change does not steal focus", async t => {
  const projects = ["North","South","West"].map(id=>({
    id, name:"Atlas "+id, favorite:true, conversationCount:3, lastActivityAt:null,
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
      const initial = ` + JSON.stringify(projects) + `
      window.opened = []
      window.changes = []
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
        const [projects,update] = React.useState(initial)
        const toggle = id => {
          window.changes.push(id)
          window.publish = () => update(rows=>rows.map(row=>row.id === id ? {...row,favorite:!row.favorite} : row))
        }
        return <TooltipProvider><CodevalancheStudioProjectsBoardView projects={projects} view={view} setView={setView}
          onOpen={id => window.opened.push(id)} statusOf={statusOf}
          onToggleFavorite={toggle}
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
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/deep-favorites-"+n+".png",animations:"disabled"})
  }
  const favorite = board.getByTestId("board-project-favorite")
  const publish = () => page.evaluate(()=>(window as unknown as ProjectsWindow).publish())
  const focused = (target:typeof search) => target.evaluate(node => node === document.activeElement && node.matches(":focus-visible"))
  await board.getByRole("radio",{name:/^Favorites/}).click()
  assert.deepEqual(await rows.evaluateAll(nodes=>nodes.map(node=>node.getAttribute("title"))),["Atlas North","Atlas South","Atlas West"])
  await favorite.nth(1).press("Enter")
  await shot(1)
  await publish()
  await board.getByTitle("Atlas South",{exact:true}).waitFor({state:"detached"})
  await shot(2)
  const next = await focused(board.getByTitle("Atlas West",{exact:true}))
  await favorite.first().press("Space")
  await search.focus()
  await publish()
  await board.getByTitle("Atlas North",{exact:true}).waitFor({state:"detached"})
  assert.equal(await focused(search),true)
  await page.keyboard.type("West")
  assert.equal(await search.inputValue(),"West")
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Tab")
  assert.equal(await focused(favorite),true)
  await page.keyboard.press("Enter")
  await publish()
  await clear.waitFor()
  await shot(3)
  const empty = await focused(clear)
  await clear.press("Enter")
  await rows.nth(2).waitFor()
  assert.equal(await focused(search),true)
  await shot(4)
  assert.deepEqual(await page.evaluate(()=>{
    const {opened,unexpected,changes} = window as unknown as ProjectsWindow
    return {opened,unexpected,changes}
  }),{opened:[],unexpected:[],changes:["South","North","West"]})
  assert.deepEqual(errors,[])
  assert.deepEqual({next,empty},{next:true,empty:true})
})
