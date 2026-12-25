import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("the keyboard walks the search results and opens one without the mouse", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null",
      "next/link": 'module.exports=p=>require("react").createElement("a",{href:"#",className:p.className,"data-search-result":p["data-search-result"],onClick:e=>{e.preventDefault();window.opened.push(p.href);p.onClick?.(e)}},p.children)',
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB+
        ";exports.formatCodevalancheStudioNumber=n=>{return String(n)}",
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
        exports.buildStudioConversationHref=(workspace,id)=>{return "/studio/"+id}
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
      import {CodevalancheStudioSidebarOverlays as Overlays} from "@/app/studio/_components/CodevalancheStudioSidebarOverlays"
      const ws={id:"project",name:"Sample"}
      const results=["one","two","three"].map(id=>({workspace:ws,conversation:{id,title:id}}))
      window.opened=[]
      function App(){
        const [query,type]=React.useState("")
        const [shown,settle]=React.useState("")
        const [open,show]=React.useState(true)
        window.settle=settle
        window.show=show
        return <Overlays selectedWorkspace={ws} workspaces={[ws]} projectWorkspaces={[ws]}
          searchOpen={open} searchQuery={query} setSearchQuery={type} searchResultsQuery={shown}
          setSimpleOverlayOpen={(_,on)=>show(on)} closeStudioOverlay={()=>show(false)}
          conversationSearchResults={results} searchResultsWindow={{window:{windowed:false},viewportProps:{},measureRow:()=>null,
            rows:results.map((item,index)=>({item,index,key:item.conversation.id}))}}
          projectPendingRename={null} projectRenameValue="" projectPendingRemoval={null}
          projectPendingArchive={null} archivedPendingDelete={null} isLogoutConfirmOpen={false}/>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,bundle)
  page.setDefaultTimeout(7500)
  const field=page.getByRole("dialog").locator("input").first()
  const focused=()=>page.evaluate(()=>document.activeElement?.tagName==="INPUT"?"field":(document.activeElement as HTMLElement).innerText.replace("today","").trim())
  const opened=()=>page.evaluate(()=>(window as any).opened)
  await field.fill("o")
  await page.keyboard.press("Enter")
  assert.deepEqual(await opened(),[],"the results on screen still answer the previous text")
  await page.evaluate(()=>(window as any).settle("o"))
  await page.keyboard.press("ArrowUp")
  assert.equal(await focused(),"field")
  for (const expected of ["one","two","three","three"]) {
    await page.keyboard.press("ArrowDown")
    assert.equal(await focused(),expected)
  }
  await page.keyboard.press("ArrowUp")
  await page.keyboard.press("Enter")
  assert.deepEqual(await opened(),["/studio/two"])
  await page.getByRole("dialog").waitFor({state:"detached"})
  await page.evaluate(()=>(window as any).show(true))
  await field.focus()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowUp")
  assert.equal(await focused(),"field")
  await page.keyboard.press("Enter")
  assert.deepEqual(await opened(),["/studio/two","/studio/one"],"Enter in the field opens the first result")
  assert.deepEqual(errors,[])
})
