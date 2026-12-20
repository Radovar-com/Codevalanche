import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: a bad search result leaves the real query field and focus usable", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null",
      "next/link": 'module.exports=p=>require("react").createElement("a",{href:p.href},p.children)',
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB+
        ";exports.formatCodevalancheStudioNumber=n=>{window.formats++;return String(n)}",
      "lib/localization/codevalancheLocalizationRuntime": `
        const{createCodevalancheTranslator}=require('@/lib/localization/codevalancheLocaleMessages')
        const snapshot={translator:createCodevalancheTranslator('en'),systemLocales:['en']}
        exports.useCodevalancheTextDirection=()=>"ltr"
        exports.getCodevalancheLocalizationSnapshot=exports.getCodevalancheLocalizationServerSnapshot=exports.useCodevalancheLocalization=()=>snapshot
        exports.subscribeCodevalancheLocalization=()=>()=>{}`,
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=()=>window.reports++",
      "components/ui/confirm-dialog": "exports.ConfirmDialog=()=>null",
      "app/studio/_components/CodevalancheLogoutConfirmDialog": "exports.CodevalancheLogoutConfirmDialog=()=>null",
      "app/studio/_components/codevalancheStudioConversationData": `
        exports.buildStudioConversationHref=(workspace,id)=>{
          if(id==="bad") throw Error("synthetic search row")
          return "/studio/"+id
        }
        exports.formatConversationUpdatedAt=()=>"today"`,
      "app/studio/_components/codevalancheStudioConversationTitleDisplay": "exports.displayCodevalancheStudioConversationTitle=s=>s",
      "app/studio/_components/codevalancheStudioProjectlessTask": "exports.describeCodevalancheStudioWorkspaceName=w=>w.name",
      "app/studio/_components/CodevalancheStudioFailureText": "exports.CodevalancheStudioDisplayMessageText=()=>null",
      "app/studio/_components/CodevalancheStudioSidebarSearchEmptyState": "exports.CodevalancheStudioSidebarSearchEmptyState=()=>null",
      "app/studio/_components/CodevalancheConversationSearchSnippet": "exports.CodevalancheConversationSearchSnippet=()=>null",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {CodevalancheStudioSidebarOverlays as Overlays} from "@/app/studio/_components/CodevalancheStudioSidebarOverlays"
      const ws={id:"project",name:"Sample"}
      window.reports=window.formats=0
      function App(){
        const [resource,release]=React.useState("start")
        const [query,type]=React.useState("")
        const [open,show]=React.useState(false)
        const [,refresh]=React.useReducer(n=>n+1,0)
        window.refresh=()=>flushSync(refresh)
        window.show=show
        window.release=release
        const result={workspace:ws,conversation:{id:resource,title:resource}}
        const rows=[{item:result,index:0,key:resource}]
        return <>
          <textarea aria-label="draft" />
          <Overlays selectedWorkspace={ws} workspaces={[ws]} projectWorkspaces={[ws]}
            searchOpen={open} searchQuery={query} setSearchQuery={type}
            searchResultsQuery={resource} setSimpleOverlayOpen={(_,on)=>show(on)}
            conversationSearchResults={[result]} searchResultsWindow={{
              window:{windowed:false},viewportProps:{},measureRow:()=>null,rows}}
            projectPendingRename={null} projectRenameValue="" projectPendingRemoval={null}
            projectPendingArchive={null} archivedPendingDelete={null} isLogoutConfirmOpen={false}/>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,bundle)
  page.setDefaultTimeout(7500)
  const draft=page.getByLabel("draft")
  await draft.fill("not sent")
  await t.test("ten closed sidebar updates do not format hidden results",async()=>{
    assert.equal(await page.evaluate(()=>{
      const w=window as any
      w.formats=0
      for(let i=0;i<10;i++) w.refresh()
      return w.formats
    }),0)
  })
  await page.evaluate(()=>(window as any).show(true))
  const field=page.getByRole("dialog").locator("input").first()
  await field.fill("bad")
  await field.evaluate(input=>{(window as any).original=input})
  const release=(key:string)=>page.evaluate(name=>(window as any).release(name),key)
  await release("bad")
  const notice=page.locator("[data-panel-error]")
  await notice.waitFor()
  assert.equal(await notice.getAttribute("data-panel-error"),"search-results")
  assert.equal(await field.evaluate(node=>node===document.activeElement && node===(window as any).original),true)
  await page.keyboard.type(" new")
  assert.equal(await field.inputValue(),"bad new")
  assert.equal(await page.evaluate(()=>(window as any).reports),1,"typing ahead of the deferred result does not retry the old row")
  await release("bad new")
  await notice.waitFor({state:"detached"})
  await page.getByRole("link",{name:/bad new/}).waitFor()
  assert.equal(await field.evaluate(node=>node===document.activeElement && node===(window as any).original),true)
  await field.press("Escape")
  await page.getByRole("dialog").waitFor({state:"detached"})
  assert.equal(await draft.inputValue(),"not sent")
  assert.deepEqual(errors.filter(error=>!error.includes("synthetic search row")),[])
})
