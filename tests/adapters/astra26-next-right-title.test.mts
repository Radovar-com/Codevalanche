import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB} from "../_helpers/codevalancheStudioPanesFixture.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Files names the open file in the editor and keeps Mobile and Desktop readable in the tree",async t=>{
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
        const [project,setProject]=React.useState(undefined)
        window.labelProject=setProject
        const choose=name=>{
          window.opens.push(name)
          select(name)
        }
        return <TooltipProvider><div className="h-screen">
          <CodeWorkspace workspaceId="atlas" workspaceName={project} tree={tree} treeTruncated={false} selectedPath={path} fileLoading={false}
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
  const file=(i:number)=>tree.getByText(names[i],{exact:true})
  const row=(i:number)=>file(i).locator("xpath=ancestor::button")
  const title=page.getByTestId("codevalanche-studio-file-breadcrumb-path")
  async function measure(target:typeof title, i:number){
    return target.evaluate((label,expected)=>{
      const parent=label.closest("nav,button")!.getBoundingClientRect()
      const box=label.getBoundingClientRect()
      const leaf=document.createTreeWalker(label,NodeFilter.SHOW_TEXT)
      const glyphs:DOMRect[]=[]
      for(let node=leaf.nextNode();node;node=leaf.nextNode()){
        const range=document.createRange()
        for(let j=0;j<(node.textContent?.length??0);j++){
          range.setStart(node,j)
          range.setEnd(node,j+1)
          glyphs.push(range.getBoundingClientRect())
        }
      }
      const suffix=glyphs.slice("UserPreferences".length)
      return {exact:label.textContent===expected,readable:label.scrollWidth<=label.clientWidth+1&&label.scrollHeight<=label.clientHeight+1&&
        glyphs.every(g=>g.width>0&&g.left>=Math.max(parent.left,box.left)-1&&g.right<=Math.min(parent.right,box.right)+1&&
          g.top>=Math.max(box.top,parent.top)-1&&g.bottom<=Math.min(box.bottom,parent.bottom)+1),
        together:suffix.length>0&&suffix.every(g=>Math.abs(g.top-suffix[0].top)<1)}
    },names[i])
  }
  type Reading=Awaited<ReturnType<typeof measure>>
  const observations:{n:number|undefined;editor:Reading;tree:Reading}[]=[]
  async function read(i:number,n?:number){
    await page.getByRole("textbox",{name:new RegExp(names[i],"u")}).waitFor()
    await settled(page)
    if(shotsFolder&&n)await page.screenshot({path:shotsFolder+"/next-right-title-"+n+".png"})
    observations.push({n,editor:await measure(title,i),tree:await measure(file(i),i)})
  }
  await title.waitFor()
  await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
  for(const [index,width] of [375,960].entries()){
    await page.setViewportSize({width,height:640})
    await row(0).focus()
    await page.keyboard.press("Tab")
    assert.equal(await row(1).evaluate(el=>el===document.activeElement),true)
    await read(0,index*2+1)
    await page.keyboard.press("Enter")
    await read(1,index*2+2)
    await row(0).click()
  }
  await page.setViewportSize({width:375,height:640})
  await page.evaluate(()=>Reflect.get(window,"labelProject")("Atlas"))
  await title.locator("xpath=ancestor::nav").getByText("Atlas",{exact:true}).waitFor()
  await read(0)
  t.diagnostic(JSON.stringify(observations))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opens")),[names[1],names[0],names[1],names[0]])
  assert.ok(observations.every(x=>[x.editor,x.tree].every(s=>s.exact&&s.readable&&s.together)),
    "the editor and tree must distinguish the complete names, without splitting Mobile.ts or Desktop.ts")
})
