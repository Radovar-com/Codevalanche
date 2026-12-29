import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Projects describes a filter covering both errors and pending items without asking for an answer to every item", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioProjectsBoardView } from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import { TooltipProvider } from "@/components/ui/tooltip"
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      const project = (id, name) => ({id, name, favorite:false, conversationCount:3, lastActivityAt:null})
      const projects = [project("a","Atlas North"),project("b","Atlas South"),project("c","Lighthouse")]
      const statusOf = id => ({waiting:id==="a" ? 2 : 0, errors:id==="b" ? 1 : 0, working:id==="c"})
      window.opened = []
      function Fixture(){
        const [view,setView] = React.useState("list")
        return <TooltipProvider><CodevalancheStudioProjectsBoardView embedded projects={projects} view={view} setView={setView}
          onOpen={id => window.opened.push(id)} onToggleFavorite={()=>{}} onUnarchive={async()=>false} statusOf={statusOf}
          renderCover={()=>null} renderIcon={()=> <span aria-hidden="true" />} /></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
    stubsByModule: {
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:960,height:680}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(6000)
  const filter = page.getByRole("radio", {name:/^(Waiting for you|Needs attention)/})
  await filter.waitFor()
  const rows = page.getByTestId("board-project-row")
  assert.equal(await rows.count(),3)
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/project-attention-1.png",animations:"disabled"})
  await filter.click()
  assert.equal(await filter.getAttribute("aria-checked"), "true")
  const visible = await rows.evaluateAll(nodes => nodes.map(n => n.getAttribute("title")).sort())
  assert.deepEqual(visible, ["Atlas North","Atlas South"])
  const pending = rows.filter({hasText:"Atlas North"}).locator('[data-slot="status-pill"]')
  const error = rows.filter({hasText:"Atlas South"}).locator('[data-slot="status-pill"]')
  assert.equal(await error.innerText(), "1 error")
  const label = await pending.innerText()
  const fullyShown = await pending.locator("span").last().evaluate(n => n.scrollWidth <= n.clientWidth + 1)
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/project-attention-2.png",animations:"disabled"})
  await rows.filter({hasText:"Atlas South"}).press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as unknown as {opened:string[]}).opened), ["b"])
  assert.deepEqual(errors,[])
  assert.match(await filter.innerText(), /^Needs attention/)
  assert.equal(label,"Needs attention: 2")
  assert.ok(fullyShown, "the count remains visible")
})
