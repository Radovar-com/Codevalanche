import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: a failed board does not disable navigation behind its portal", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=()=>window.reports++",
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/ProviderIcon": "exports.ProviderIcon=()=>null",
      "app/studio/_components/CodevalancheStudioBoardProjectCard": "exports.CodevalancheStudioBoardProjectCard=()=>null",
      "app/studio/_components/project-settings/codevalancheStudioArchiveProject": "exports.unarchiveCodevalancheStudioProject=()=>false",
      "app/studio/_components/codevalancheStudioBoardViewPreference": "exports.useCodevalancheStudioBoardView=()=>['list',()=>{}]",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioPanelBoundary as Boundary} from "@/app/studio/_components/CodevalancheStudioPanelBoundary"
      import {CodevalancheStudioProjectsBoard as Projects, CodevalancheStudioConversationsBoard as Tasks,
        CodevalancheStudioOpenBoard as Open} from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import {CODEVALANCHE_STUDIO_BOARD_SLOT_ID as slot} from "@/app/studio/_components/codevalancheStudioHomeBoardsStore"
      window.reports=0
      const noop=()=>{}
      const broken=new Proxy([], {get(target,key) {
        if (key==="length") throw Error("synthetic board")
        return target[key]
      }})
      function App(){
        const [state,update]=React.useState({board:"",fault:false})
        window.switchBoard=(board,fault)=>update({board,fault})
        const items=state.fault?broken:[]
        return <>
          <Boundary name="sidebar">
            <nav>{["projects","conversations","open"].map(name=>
              <button key={name} onClick={()=>update({board:name,fault:false})}>{name}</button>)}</nav>
            <div inert hidden>
              {state.board==="projects" && <Projects projects={items} onOpen={noop} onToggleFavorite={noop} onNewProject={noop}/>}
              {state.board==="conversations" && <Tasks conversations={items} onNew={noop} creating={false} onOpenArchived={noop}/>}
              {state.board==="open" && <Open items={items} onNewProject={noop}/>}
            </div>
          </Boundary>
          <div id={slot}/>
          <textarea aria-label="editor"/>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  page.setDefaultTimeout(7500)
  const editor = page.getByLabel("editor")
  await editor.fill("keep")
  const original = await editor.elementHandle()
  let count = 0
  for (const [name, next] of [["projects","conversations"], ["conversations","open"], ["open","projects"]]) {
    const change = (fault:boolean) => page.evaluate(([board, bad])=>(window as any).switchBoard(board,bad),[name, fault])
    const fail = page.locator("[data-panel-error]")
    await change(true)
    await fail.waitFor()
    assert.equal(await fail.getAttribute("data-panel-error"), "board-"+name)
    await change(false)
    await fail.getByRole("button").click()
    await page.getByTestId("board-"+name).waitFor()
    await change(true)
    await fail.waitFor()
    await page.getByRole("button",{name:next, exact:true}).click()
    await page.getByTestId("board-"+next).waitFor()
    assert.equal(await fail.count(), 0)
    await editor.press("End")
    await page.keyboard.type("X")
    assert.equal(await editor.inputValue(), "keep"+"X".repeat(++count))
    assert.ok(await original.evaluate(node=>node.isConnected))
    assert.equal(await page.evaluate(()=>(window as any).reports), count*2)
  }
  assert.deepEqual(errors.filter(error=>!error.includes("synthetic board")), [])
})
