import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB} from "../_helpers/codevalancheStudioPanesFixture.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Files makes identifiers readable before selection and keeps the tree beside the loading and open editor",async t=>{
  const names=["UserPreferencesMobile.ts","UserPreferencesDesktop.ts","workspace-activity-notifications.integration.test.ts","README.md"]
  const script=await buildCodevalancheChromiumBundle({
    stubsBySpec:{"next/dynamic":CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB},
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodeWorkspace} from "@/app/studio/_components/CodevalancheStudioCodeWorkspace"
      import {TooltipProvider} from "@/components/ui/tooltip"
      window.fetch=()=>{throw Error("unexpected request")}
      window.opens=[]
      const tree=${JSON.stringify(names)}.map(name=>({name,path:name,kind:"file",size:21}))
      const noop=()=>{}
      function Files(){
        const [path,select]=React.useState(null)
        const [busy,load]=React.useState(false)
        const [filter,search]=React.useState("")
        const choose=name=>{
          window.opens.push(name)
          load(true)
          window.release=()=>{select(name);load(false)}
        }
        window.closeFile=()=>select(null)
        return <TooltipProvider><div className="h-screen">
          <CodeWorkspace workspaceId="atlas" tree={tree} treeTruncated={false} selectedPath={path} fileLoading={busy}
            codeContent={path?"export const data = 1":""} conflict={null} onResolveConflict={noop}
            draftRestored={false} draftPersistenceFailed={false} onDismissDraftNotice={noop}
            selectedFileUnsupported={null} isDirty={false} isSaving={false} isCreatingFile={false}
            fileSearch={filter} onChangeFileSearch={search} searchReplace={{state:{status:"idle"}}}
            fileOperationTargetPath="" deleteConfirmation="" isRunningFileOperation={false}
            newFilePath="" newFileTemplate="component" newFileTitle=""
            onSelectPath={choose} onChangeContent={noop} onSave={noop} onCreateFile={async()=>false}
            onChangeFileOperationTargetPath={noop} onChangeDeleteConfirmation={noop}
            onRunFileOperation={async()=>false} onDeleteSelectedFile={async()=>false}
            onChangeNewFilePath={noop} onChangeNewFileTemplate={noop} onChangeNewFileTitle={noop}/>
        </div></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Files/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"dark",viewport:{width:375,height:640},
  })
  const tree=page.locator('[data-codevalanche-pane-scroll="file-tree"]')
  const hint=page.getByTestId("codevalanche-studio-file-empty-state")
  const metrics=[]
  async function shot(n:number){
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-files-"+n+".png",animations:"disabled"})
  }
  for(const [i,width] of [375,960].entries()){
    await page.setViewportSize({width,height:640})
    await hint.waitFor()
    assert.match(await hint.innerText(),/Pick a file from the project's files/)
    await shot(i*4+1)
    const target=tree.getByText(names[i===0?0:2],{exact:true})
    const measure=await target.evaluate(el=>({width:el.clientWidth,needed:el.scrollWidth}))
    const initial=await tree.boundingBox()
    assert.ok(initial)
    await tree.evaluate(el=>Reflect.set(window,"originalTree",el))
    await target.locator("xpath=ancestor::button").press("Enter")
    await page.locator("section [data-screen-loading]").waitFor()
    assert.equal(await hint.count(),0)
    await shot(i*4+2)
    const pending=await tree.boundingBox()
    assert.ok(pending)
    await page.evaluate(()=>Reflect.get(window,"release")())
    const editor=page.getByRole("textbox",{name:/UserPreferencesMobile|workspace-activity-notifications/})
    await editor.waitFor()
    await shot(i*4+3)
    const opened=await tree.boundingBox()
    const content=await editor.boundingBox()
    assert.ok(opened&&content)
    assert.ok(await tree.evaluate(el=>el===Reflect.get(window,"originalTree")))
    assert.ok(content.width>0&&content.x<opened.x&&pending.x>0)
    assert.ok(Math.abs(opened.width-pending.width)<=1)
    await page.evaluate(()=>Reflect.get(window,"closeFile")())
    await hint.waitFor()
    await shot(i*4+4)
    assert.equal((await tree.boundingBox())?.width,initial.width)
    metrics.push({pane:width,...measure,emptyTree:initial.width,opened:opened.width})
  }
  t.diagnostic(JSON.stringify(metrics))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opens")),[names[0],names[2]])
  assert.ok(metrics.every(m=>m.width>=m.needed-1),"the unselected pane has room for both identities")
})
