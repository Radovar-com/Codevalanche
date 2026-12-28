import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("removing a document by keyboard leaves the next preview ready, then the sole remaining one", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPdfPreview":"module.exports={}",
      "app/studio/_components/CodevalancheStudioComposerPluginPicker":"module.exports={}",
      "app/studio/_components/ProjectActions":"module.exports={}",
    },
    entry:`
      import {useState} from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioChatPendingAttachments as Files} from "@/app/studio/_components/CodevalancheStudioChatComposerAttachments"
      import {CodevalancheStudioChatAttachmentPreviewDialog as Preview} from "@/app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog"
      import {useCodevalancheChatAttachmentPreviewState} from "@/app/studio/_components/useCodevalancheChatAttachmentPreview"
      const docs = ["Orders", "Returns", "Totals"].map(name => ({
        kind:"document", localId:name, fileName:name+".txt", status:"ready", mimeType:"text/plain",
        previewText:name, sizeBytes:name.length, previewUrl:"data:text/plain,"+name
      }))
      window.calls = []
      function App(){
        const [files, setFiles] = useState(docs)
        const state = useCodevalancheChatAttachmentPreviewState()
        return <main className="p-6">
          <Files attachments={files} attachmentFeedback={null}
            onRemoveAttachment={id => { window.calls.push("remove "+id); setFiles(list => list.filter(f => f.localId !== id)) }}
            onPreviewAttachment={doc => {window.calls.push("view "+doc.localId); state.openAttachmentPreview(doc)}}
            onDismissAttachmentFeedback={() => {}} />
          <textarea aria-label="Message" defaultValue="Summarize the attached orders." />
          {state.previewAttachment && <Preview attachment={state.previewAttachment} zoom={state.attachmentPreviewZoom}
            zoomPercent={state.attachmentPreviewZoom*100} onAdjustZoom={state.adjustAttachmentPreviewZoom} onClose={state.closeAttachmentPreview}/>}
        </main>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(), viewport:{width:720,height:380}, language:"en", theme:"light",
  })
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/deep-remove-" + n + ".png",animations:"disabled"})
  }
  const doc = (name:string) => page.getByTestId("studio-pending-file-attachments").locator('[role="button"]').filter({hasText:name+".txt"})
  const focused = (name:string) => doc(name).evaluate(el => el === document.activeElement)
  const close = async (name:string) => {
    await page.getByRole("dialog").getByText(name,{exact:true}).waitFor()
    await page.keyboard.press("Escape")
    await page.getByRole("dialog").waitFor({state:"detached"})
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "button")
    assert.ok(await focused(name))
  }
  await doc("Returns").press("Enter")
  await close("Returns")
  await page.keyboard.press("Tab")
  assert.equal(await doc("Returns").locator("button").evaluate(el => el === document.activeElement), true)
  await shot(1)
  await page.keyboard.press("Enter")
  await doc("Returns").waitFor({state:"detached"})
  await shot(2)
  const next = await focused("Totals")
  await page.keyboard.press("Enter")
  if (next) await close("Totals")
  await doc("Totals").locator("button").press("Space")
  await doc("Totals").waitFor({state:"detached"})
  await shot(3)
  const only = await focused("Orders")
  await page.keyboard.press("Enter")
  if (only) await close("Orders")
  assert.equal(await page.getByRole("textbox").inputValue(), "Summarize the attached orders.")
  assert.deepEqual(errors, [])
  assert.deepEqual({next,only,calls:await page.evaluate(() => (window as any).calls)}, {
    next:true, only:true, calls:["view Returns","remove Returns","view Totals","remove Totals","view Orders"],
  })
})
