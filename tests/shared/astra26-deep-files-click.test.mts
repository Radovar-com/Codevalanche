import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB} from "../_helpers/codevalancheStudioPanesFixture.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("A double-click on README must not follow a link that appeared under the file row",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsBySpec:{"next/dynamic":CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB},
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodeWorkspace} from "@/app/studio/_components/CodevalancheStudioCodeWorkspace"
      import {TooltipProvider} from "@/components/ui/tooltip"
      window.fetch=()=>{throw Error("unexpected request")}
      window.followed=[]
      window.clicks=[]
      document.addEventListener("click",event=>{
        window.clicks.push([event.target.tagName,event.detail,event.clientX,event.clientY])
      },true)
      const tree=["README.md","CHANGELOG.md","NOTES.md"].map(name=>({name,path:name,kind:"file",size:185}))
      const content="Project overview and links"+String.fromCharCode(10,10)+["Setup","Usage","Testing","Configuration","Troubleshooting"].map(label=>"["+label+" instructions for the team](#section)").join(String.fromCharCode(10,10))
      const noop=()=>{}
      function Files(){
        const [path,select]=React.useState(null)
        window.selectFile=select
        return <TooltipProvider><div className="h-screen" onClick={event=>{
          if(event.target.closest("a")){event.preventDefault();window.followed.push(event.target.textContent)}
        }}>
          <CodeWorkspace workspaceId="atlas" tree={tree} treeTruncated={false} selectedPath={path}
            codeContent={path?content:""} conflict={null} onResolveConflict={noop}
            draftRestored={false} draftPersistenceFailed={false} onDismissDraftNotice={noop}
            selectedFileUnsupported={null} isDirty={false} isSaving={false} isCreatingFile={false}
            fileSearch="" onChangeFileSearch={noop} searchReplace={{state:{status:"idle"}}}
            fileOperationTargetPath="" deleteConfirmation="" isRunningFileOperation={false}
            newFilePath="" newFileTemplate="component" newFileTitle=""
            onSelectPath={select} onChangeContent={noop} onSave={noop} onCreateFile={async()=>false}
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
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:960,height:540},
  })
  const name=page.locator("aside").getByText("README.md",{exact:true})
  const preview=page.getByTestId("codevalanche-studio-file-markdown-preview")
  const links=preview.getByRole("link")
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-files-click-"+n+".png",animations:"disabled"})
  }
  await name.waitFor()
  await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
  const row=await name.locator("xpath=ancestor::button").boundingBox()
  assert.ok(row)
  await name.locator("xpath=ancestor::button").press("Enter")
  await links.first().waitFor()
  const point=await links.evaluateAll((all,box)=>{
    for(const a of all){
      const r=a.getBoundingClientRect()
      const left=Math.max(r.left,box.x),right=Math.min(r.right,box.x+box.width)
      const top=Math.max(r.top,box.y),bottom=Math.min(r.bottom,box.y+box.height)
      if(right-left>8&&bottom-top>4)return {x:left+24,y:(top+bottom)/2}
    }
    return null
  },row)
  assert.ok(point,"need a real row/link overlap")
  await page.evaluate(()=>Reflect.get(window,"selectFile")(null))
  await page.getByTestId("codevalanche-studio-file-empty-state").waitFor()
  await page.mouse.move(point.x,point.y)
  await shot(1)
  await page.mouse.dblclick(point.x,point.y)
  await preview.waitFor()
  await shot(2)
  const accidental=await page.evaluate(()=>Reflect.get(window,"followed").length)
  const pair=await page.evaluate(()=>Reflect.get(window,"clicks").slice(-2).map((click:unknown[])=>click.slice(0,2)))
  const setup=preview.getByRole("link",{name:"Setup instructions for the team"})
  await setup.click()
  const afterClick=await page.evaluate(()=>Reflect.get(window,"followed").slice())
  await setup.focus()
  await page.keyboard.press("Enter")
  const afterEnter=await page.evaluate(()=>Reflect.get(window,"followed").slice())
  await shot(3)
  await links.last().click()
  const result=await page.evaluate(()=>({clicks:Reflect.get(window,"clicks"),followed:Reflect.get(window,"followed")}))
  t.diagnostic(JSON.stringify({point,accidental,result}))
  assert.deepEqual(errors,[])
  assert.deepEqual(pair,[["BUTTON",1],["A",2]])
  assert.equal(accidental,0)
  assert.deepEqual(afterClick,["Setup instructions for the team"])
  assert.deepEqual(afterEnter,["Setup instructions for the team","Setup instructions for the team"])
  assert.deepEqual(result.followed,[...afterEnter,"Troubleshooting instructions for the team"])
})
