import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type OpenWindow = Window & { opened: string[], unexpected: string[] }

test("Open: Show all clears both filters and hands typing back to the search box", async t => {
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
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-open-return-"+n+".png",animations:"disabled"})
  }
  const search = page.getByTestId("board-search")
  const rows = page.getByTestId("board-open-row")
  const tasks = page.getByTestId("board-open-filter-task")
  const clear = page.getByTestId("board-empty").getByRole("button",{name:"Show all",exact:true})
  await tasks.press("Enter")
  await search.focus()
  await page.keyboard.type("missing")
  await clear.waitFor()
  await page.keyboard.press("Tab")
  assert.equal(await clear.evaluate(node=>node === document.activeElement),true)
  await shot(1)
  await page.keyboard.press("Enter")
  await rows.nth(2).waitFor()
  await shot(2)
  assert.equal(await tasks.getAttribute("aria-pressed"),"false")
  assert.equal(await search.inputValue(),"")
  const focus = await search.evaluate(node=>node === document.activeElement)
  const afterPaint = await page.evaluate(()=>new Promise<string>(resolve=>{
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const active = document.activeElement
      resolve(active?.getAttribute("data-testid") ?? active?.tagName ?? "none")
    }))
  }))
  await page.keyboard.press("a")
  const typed = await search.inputValue()
  await shot(4)
  await page.keyboard.press("Backspace")
  await page.keyboard.insertText("京都")
  await shot(3)
  const value = await search.inputValue()
  const matches = await rows.count()
  await page.keyboard.press("Enter")
  const result = await page.evaluate(()=>{
    const {opened,unexpected}=window as unknown as OpenWindow
    return {opened,unexpected}
  })
  assert.deepEqual(errors,[])
  assert.deepEqual({focus,afterPaint,typed,value,matches,...result},
    {focus:true,afterPaint:"board-search",typed:"a",value:"京都",matches:1,opened:["b"],unexpected:[]})
})
