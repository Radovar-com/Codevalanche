import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type OpenWindow = Window & { opened: string[], unexpected: string[] }

test("Open: composing or repeating Enter must not select a recent task", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioOpenBoard } from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import { TooltipProvider } from "@/components/ui/tooltip"
      window.opened = []
      window.unexpected = []
      window.fetch = async (url, init) => {
        const method = init?.method ?? url?.method ?? "GET"
        if (method === "GET" && String(url?.url ?? url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        window.unexpected.push(method + " " + url)
        throw Error("Unexpected request")
      }
      const items = [
        {key:"a",kind:"task",title:"Atlas 東京",projectName:"North",workspaceId:"north"},
        {key:"b",kind:"task",title:"Atlas 京都",projectName:"South",workspaceId:"south"},
        {key:"c",kind:"project",title:"Atlas",projectName:null,workspaceId:"atlas"}
      ].map(row=>({...row,at:null,onOpen:()=>window.opened.push(row.key)}))
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<TooltipProvider><CodevalancheStudioOpenBoard items={items}/></TooltipProvider>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-open-key-"+n+".png",animations:"disabled"})
  }
  const calls = () => page.evaluate(()=>(window as unknown as OpenWindow).opened)
  const search = page.getByTestId("board-search")
  const rows = page.getByTestId("board-open-row")
  await page.getByTestId("board-open-filter-task").press("Enter")
  await search.focus()
  await page.keyboard.type("Atlas ")
  assert.equal(await rows.count(),2)
  await shot(1)
  // Browser events isolate composition confirmation. No operating-system IME is installed by the fixture.
  await search.evaluate(node=>node.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true})))
  await page.keyboard.insertText("東京")
  assert.equal(await rows.getAttribute("title"),"Atlas 東京")
  await search.dispatchEvent("keydown",{key:"Enter",code:"Enter",isComposing:true})
  await search.dispatchEvent("keyup",{key:"Enter",code:"Enter",isComposing:true})
  await search.evaluate(node=>node.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true,data:"東京"})))
  await shot(2)
  const composition = await calls()
  assert.equal(await search.inputValue(),"Atlas 東京")
  await page.keyboard.down("Enter")
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  const held = await calls()
  await search.fill("京都")
  await shot(3)
  await page.keyboard.press("Enter")
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>(window as unknown as OpenWindow).unexpected),[])
  assert.deepEqual({composition,held,final:await calls()},{composition:[],held:["a"],final:["a","b"]})
})
