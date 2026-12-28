import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB} from "../_helpers/codevalancheStudioPanesFixture.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Files keeps both distinguishing endings and file sizes readable beside an open editor",async t=>{
  const names=["UserPreferencesMobile.ts","UserPreferencesDesktop.ts","README.md"]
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
        const [path,select]=React.useState(tree[0].path)
        const [filter,search]=React.useState("")
        const choose=name=>{
          window.opens.push(name)
          select(name)
        }
        return <TooltipProvider><div className="h-screen">
          <CodeWorkspace workspaceId="atlas" tree={tree} treeTruncated={false} selectedPath={path} fileLoading={false}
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
  const observations=[]
  const file=(i:number)=>tree.getByText(names[i],{exact:true})
  const row=(i:number)=>file(i).locator("xpath=ancestor::button")
  await page.getByRole("textbox",{name:/UserPreferencesMobile/}).waitFor()
  await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
  for(const [index,width] of [375,960].entries()){
    await page.setViewportSize({width,height:640})
    await row(0).focus()
    await page.keyboard.press("Tab")
    assert.equal(await row(1).evaluate(el=>el===document.activeElement),true)
    await settled(page)
    for(const n of [0,1]){
      observations.push(await file(n).evaluate(el=>{
        const row=el.closest("button")!,size=row.querySelector("bdi")!
        const r=row.getBoundingClientRect(),s=size.getBoundingClientRect()
        const text=document.createRange()
        text.selectNodeContents(el)
        const lines=Array.from(text.getClientRects())
        return {name:el.textContent,size:size.textContent,
          readable:el.scrollWidth<=el.clientWidth+1&&lines.every(l=>l.left>=r.left-1&&l.right<=s.left+1&&l.top>=r.top-1&&l.bottom<=r.bottom+1),
          inside:s.right<=r.right+1&&s.left>=r.left&&row.scrollWidth<=row.clientWidth+1}
      }))
    }
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-files-"+(index*2+1)+".png"})
    await page.keyboard.press("Enter")
    await page.getByRole("textbox",{name:/UserPreferencesDesktop/}).waitFor()
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-files-"+(index*2+2)+".png"})
    await row(0).click()
    await page.getByRole("textbox",{name:/UserPreferencesMobile/}).waitFor()
  }
  t.diagnostic(JSON.stringify(observations))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opens")),[names[1],names[0],names[1],names[0]])
  assert.ok(observations.every(x=>x.readable&&x.inside&&x.size==="21 B"),"read both suffixes and sizes before choosing the other file")
})
