import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("pending documents with the same basename keep their extensions visible when removing one", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioComposerPluginPicker":"module.exports={}",
      "app/studio/_components/ProjectActions":"module.exports={}",
    },
    entry:`
      import {useState} from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioChatPendingAttachments as Files} from "@/app/studio/_components/CodevalancheStudioChatComposerAttachments"
      const docs = ["csv","txt"].map(ext=>({
        localId:ext,fileName:"sales."+ext,kind:"document",status:"ready",sizeBytes:12,
        mimeType:ext==="csv"?"text/csv":"text/plain",previewUrl:"data:text/plain,sales"
      }))
      window.calls = []
      function App(){
        const [files,setFiles] = useState(docs)
        return <main className="p-6">
          <Files attachments={files} attachmentFeedback={null} onDismissAttachmentFeedback={()=>{}}
            onRemoveAttachment={id=>{window.calls.push("remove "+id);setFiles(list=>list.filter(doc=>doc.localId!==id))}}
            onPreviewAttachment={doc=>window.calls.push("preview "+doc.localId)}/>
        </main>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:390,height:220},language:"en",theme:"light",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-extension-"+n+".png",animations:"disabled"})
  }
  const doc = (ext:string) => page.getByText("sales."+ext,{exact:true})
  const remove = (ext:string) => doc(ext).locator("..").locator("button")
  const visible = (ext:string) => doc(ext).evaluate(label=>{
    const button = label.parentElement!.querySelector("button")!
    const area = button.getBoundingClientRect()
    const suffix = document.createRange()
    const name = label.firstChild!
    suffix.setStart(name,name.textContent!.length-4)
    suffix.setEnd(name,name.textContent!.length)
    const text = suffix.getBoundingClientRect()
    const line = label.getBoundingClientRect()
    return {removeShown:Number(getComputedStyle(button).opacity) > 0,
      intact:text.left >= line.left-1 && text.right <= line.right+1 && (text.right <= area.left || text.left >= area.right)}
  })
  await page.emulateMedia({reducedMotion:"reduce"})
  await doc("csv").waitFor()
  await shot(1)
  await remove("csv").focus()
  await shot(2)
  const keyboard = await visible("csv")
  await doc("txt").hover()
  await shot(3)
  const pointer = await visible("txt")
  await remove("txt").click()
  await doc("txt").waitFor({state:"detached"})
  await doc("csv").click()
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>(window as any).calls),["remove txt","preview csv"])
  assert.deepEqual({keyboard,pointer},{
    keyboard:{removeShown:true,intact:true},pointer:{removeShown:true,intact:true},
  })
})
