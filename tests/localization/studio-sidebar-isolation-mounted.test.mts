// A board hides the navigation context. Its retry must stay outside the inert subtree.
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { chromium } from "playwright"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: a broken sidebar dialog leaves navigation, draft and retry accessible", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB, "next/link": "module.exports=()=>null",
      "next/navigation": "exports.useRouter=()=>({})",
      "next/dynamic": 'module.exports=loader=>()=>window.part(String(loader).includes("AutomationsBoard")?"automations-board":"automations-dialog")',
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr'",
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=()=>window.reports++",
      "components/ui/input": "exports.Input=()=>null",
      "components/ui/search-field": "exports.SearchField=()=>null",
      "components/ui/screen-states": "exports.ErrorState=()=>null",
      "app/studio/_components/codevalancheStudioConversationTitleDisplay": "exports.displayCodevalancheStudioConversationTitle=()=>''",
      "app/studio/_components/codevalancheStudioProjectlessTask": "exports.describeCodevalancheStudioWorkspaceName=()=>''",
      "app/studio/_components/transcript/codevalancheStepSearchReveal": "exports.beginCodevalancheStepSearchReveal=()=>{}",
      "components/ui/dialog": 'exports.Dialog=p=>p.open?window.part(p.modal===false?"search":"rename-project"):null',
      "components/ui/confirm-dialog": 'exports.ConfirmDialog=p=>p.open?window.part(p.testId.replace("-confirm-dialog","")):null',
      "app/studio/_components/CodevalancheLogoutConfirmDialog": 'exports.CodevalancheLogoutConfirmDialog=p=>p.open?window.part("logout"):null',
      "app/studio/_components/CodevalancheStudioFailureText": "exports.CodevalancheStudioDisplayMessageText=()=>null",
      "app/studio/_components/CodevalancheStudioSidebarSearchEmptyState": "exports.CodevalancheStudioSidebarSearchEmptyState=()=>null",
      "app/studio/_components/CodevalancheConversationSearchSnippet": "exports.CodevalancheConversationSearchSnippet=()=>null",
      "app/studio/_components/codevalancheStudioConversationData": "exports.buildStudioConversationHref=()=>'/studio'",
      "app/studio/_components/codevalancheStudioHomeBoardsStore": 'exports.CODEVALANCHE_STUDIO_BOARD_SLOT_ID="codevalanche-studio-board-slot";exports.closeCodevalancheStudioHomeBoard=()=>{}',
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioSidebarOverlays as Overlays} from "@/app/studio/_components/CodevalancheStudioSidebarOverlays"
      import {CodevalancheStudioPanelBoundary as Boundary} from "@/app/studio/_components/CodevalancheStudioPanelBoundary"
      window.reports=0
      window.part=name=>{
        if(name===window.fault) throw Error("synthetic "+name)
        return <span data-ok={name}>{name}</span>
      }
      function App(){
        const [state,update]=React.useState({active:"",fault:"",id:"w",slot:true})
        const ws={id:state.id,name:"Synthetic"}
        window.update=change=>update(prev=>({...prev,...change}))
        window.fault=state.fault
        const is=name=>state.active===name
        return <>
          <Boundary name="sidebar">
            <input aria-label="navigation"/>
            <nav inert={state.slot} hidden={state.slot}>
              <Overlays selectedWorkspace={ws} workspaces={[ws]} projectWorkspaces={[ws]}
                searchQuery="" searchOpen={is("search")} conversationSearchResults={[]}
                searchResultsWindow={{window:{windowed:false},viewportProps:{},rows:[]}}
                automationsBoardOpen={is("automations-board")} automationsOpen={is("automations-dialog")}
                projectPendingRename={is("rename-project")?ws:null} projectRenameValue="Synthetic"
                projectPendingRemoval={is("remove-project")?ws:null}
                projectPendingArchive={is("archive-project-chats")?ws:null}
                archivedPendingDelete={is("archived-delete-conversation")?{conversation:{id:state.id,title:"x"}}:null}
                isLogoutConfirmOpen={is("logout")}/>
            </nav>
          </Boundary>
          {state.slot?<div id="codevalanche-studio-board-slot">
            {is("search") && <section className="cv-board" data-testid="existing-board"/>}
          </div>:null}
          <textarea aria-label="editor"/>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const initialCss = readFileSync(new URL("../../app/studio-home-boards.css", import.meta.url), "utf8")
  const browser = await chromium.launch({ headless:true })
  t.after(() => browser.close())
  for (const name of [
    "search", "automations-board", "automations-dialog", "rename-project",
    "archived-delete-conversation", "remove-project", "archive-project-chats", "logout",
  ]) await t.test(name, async child => {
    const {page, errors} = await openCodevalancheChromiumBundle(child, bundle, {browser, initialCss})
    child.after(()=>page.context().close())
    page.setDefaultTimeout(5000)
    const update = (change: object) => page.evaluate(c => (window as any).update(c), change)
    const navigation = page.getByLabel("navigation")
    const editor = page.getByLabel("editor")
    await navigation.fill("project")
    await editor.fill("draft")
    await update({active:name, fault:name, slot:name !== "logout"})
    const fallback = page.locator("[data-panel-error]")
    await fallback.waitFor()
    assert.equal(await fallback.getAttribute("data-panel-error"), name)
    const retry = fallback.getByRole("button")
    if (name === "search") {
      // Ctrl+F remains available above the current board. The failure must
      // actually be clickable rather than only accessible to the keyboard.
      assert.equal(await page.getByTestId("existing-board").count(), 1)
      assert.ok(await retry.evaluate(button => {
        const {x,y,width,height} = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(x+width/2, y+height/2))
      }), "the active board intercepts Retry")
    }
    await retry.focus()
    assert.ok(await retry.evaluate(node => document.activeElement === node))
    await navigation.press("End")
    await page.keyboard.type(" 2")
    await editor.press("End")
    await page.keyboard.type(" preserved")
    assert.equal(await navigation.inputValue(), "project 2")
    assert.equal(await editor.inputValue(), "draft preserved")
    await update({fault:""})
    await retry.click()
    const healthy = page.locator("[data-ok]")
    await healthy.waitFor({state:"attached"})
    assert.equal(await healthy.getAttribute("data-ok"), name)
    if (name !== "logout") {
      await update({fault:name})
      await retry.waitFor()
      await update({fault:"",id:"another"})
      await healthy.waitFor({state:"attached"})
    }
    assert.equal(await page.evaluate(()=>(window as any).reports), name === "logout" ? 1 : 2)
    assert.equal(await fallback.count(), 0)
    assert.deepEqual(errors.filter(error=>!error.includes("synthetic "+name)), [])
  })
})
