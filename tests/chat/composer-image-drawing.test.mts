import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { mkdir } from "node:fs/promises"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("draw on a copy, undo, cancel and retry a failed replacement without losing the source", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from "react"
import {createRoot} from "react-dom/client"
import {CodevalancheStudioChatPendingAttachments as Chips} from "@/app/studio/_components/CodevalancheStudioChatComposerAttachments"
import {useStudioChatAttachments} from "@/app/studio/_components/containers/useStudioChatAttachments"
const paper=document.createElement("canvas")
paper.width=640
paper.height=380
const graphics=paper.getContext("2d")
graphics.fillStyle="#F9FAF8"
graphics.fillRect(0,0,640,380)
graphics.fillStyle="#223545"
graphics.font="bold 26px sans-serif"
graphics.fillText("Monthly orders",40,62)
graphics.fillStyle="#15766E"
;[142,221,167,190,75,211,162,183].forEach((value,i)=>graphics.fillRect(40+i*72,325-value,50,value))
window.source=paper.toDataURL()
window.draft=[{kind:"image",localId:"local-1",id:"original",batchId:"batch",previewUrl:window.source,status:"ready",fileName:"orders.png",mimeType:"image/png",sizeBytes:1222}]
window.requests=[]
window.fetch=async (url,init)=>{
 const body=JSON.parse(init.body)
 window.requests.push(body)
 return window.refuse ? Response.json({error:"failed"},{status:500}) : Response.json({ok:true,attachment:{id:"edited",batchId:"batch",fileName:body.fileName,mimeType:"image/png",sizeBytes:atob(body.contentBase64).length,kind:"image"}})
}
function Harness(){
 const [items,setItems]=React.useState(window.draft)
 const controller=useStudioChatAttachments({
   conversationKey:"one",workspaceId:"demo",hasWorkspace:true,getAttachmentInputs:()=>({attachmentBatchId:"batch",pendingChatAttachments:items}),
   dispatch:event=>{if(event.type==="chat/updatePendingAttachment")setItems(old=>old.map(item=>item.localId===event.localId?{...item,...event.patch}:item))},
   setError:()=>{},updateActiveComposerDraftAttachments:(update,batch,removed)=>{window.draft=update(window.draft);if(removed)window.removed=removed}
 })
 return <main className="p-6 bg-[var(--cv-surface)] text-[var(--cv-fg)]">
  <Chips attachments={items} onPreviewAttachment={()=>{}} onRemoveAttachment={controller.handleRemoveChatAttachment}
    onAddAttachmentFiles={controller.handleAddChatAttachmentFiles} attachmentFeedback={null} onDismissAttachmentFeedback={()=>{}}/>
 </main>
}
createRoot(document.getElementById("root")).render(<Harness/>)
window.__ready=true`
  }), {viewport:{width:950,height:720},initialCss:await motionRegressionCss()})
  page.setDefaultTimeout(3000)
  const open = page.getByTestId("image-annotate")
  await page.getByTestId("studio-composer-image-attachment").waitFor()
  await open.click()
  await page.keyboard.press("Escape")
  assert.equal(await page.evaluate(() => (window as any).requests.length), 0)
  await open.click()
  const canvas = page.getByTestId("image-drawing")
  await page.locator("canvas[width='640']").waitFor()
  const pixels = () => canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())
  const original = await pixels()
  const draw = async (tool: string) => {
    await page.getByTestId("image-"+tool).click()
    const area = (await canvas.boundingBox())!
    await page.mouse.move(area.x + 98,area.y + 98)
    await page.mouse.down()
    await page.mouse.move(area.x + 245,area.y + 184)
    await page.mouse.up()
  }
  await draw("arrow")
  const arrow = await pixels()
  assert.ok(original !== arrow)
  await draw("box")
  assert.ok(arrow !== await pixels())
  await page.getByTestId("image-undo").click()
  assert.ok(arrow === await pixels())
  assert.equal(await page.getByTestId("image-redo").count(),1)
  await page.getByTestId("image-redo").click()
  assert.notEqual(await pixels(),arrow)
  await page.getByTestId("image-point").click()
  await canvas.click({position:{x:170,y:100}})
  await page.getByTestId("image-point-note").fill("Check this value.")
  await page.getByTestId("image-undo").click()
  assert.equal(await page.getByTestId("image-point-note").count(),0)
  await page.getByTestId("image-redo").click()
  assert.equal(await page.getByTestId("image-point-note").inputValue(),"Check this value.")
  await page.getByTestId("image-text").click()
  await page.getByTestId("image-label").fill("Why?")
  await canvas.click({position:{x:350,y:60}})
  assert.ok(arrow !== await pixels())
  const output = getEnvironment().ASTRA_VIDEO_SHOTS
  if (output) {
    await mkdir(output,{recursive:true})
    for (const width of [950,360]) for (const theme of ["light","dark"]) {
      await page.setViewportSize({width,height:720})
      await page.evaluate(value=>document.documentElement.classList.toggle("dark",value==="dark"),theme)
      await page.mouse.move(0,0)
      await page.screenshot({path:output+"/09-photo-"+width+"-"+theme+".png",animations:"disabled"})
    }
  }
  await page.evaluate(() => { (window as any).refuse = true })
  await page.getByTestId("image-apply").click()
  await page.getByRole("alert").waitFor()
  assert.deepEqual(await page.evaluate(() => (window as any).draft.map(item => item.id)),["original"])
  await page.evaluate(() => { (window as any).refuse = false })
  await page.getByTestId("image-apply").click()
  await canvas.waitFor({state:"detached"})
  assert.deepEqual(await page.evaluate(() => {
    const w=window as any
    return [w.draft.map(item=>item.id),w.removed.id,w.requests.at(-1).removedAttachmentIds,
      w.requests.at(-1).contentBase64!==w.source.split(",")[1],w.draft[0].fileName]
  }),[["edited"],"original",["original"],true,"orders-annotated.png"])
  assert.ok(await page.evaluate(async () => {
    const copy=new Image()
    copy.src="data:image/png;base64,"+(window as any).requests.at(-1).contentBase64
    await copy.decode()
    return copy.width===640 && copy.height>380
  }))
  assert.deepEqual(errors,[])
})
