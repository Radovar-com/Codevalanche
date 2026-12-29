import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a zoomed attachment can scroll to both ends of a receipt, then reopens at 100%", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPdfPreview": "module.exports = {}",
    },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioChatAttachmentChip as Chip} from "@/app/studio/_components/CodevalancheStudioChatAttachmentChip"
      import {CodevalancheStudioChatAttachmentPreviewDialog as Preview} from "@/app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog"
      import {useCodevalancheChatAttachmentPreviewState} from "@/app/studio/_components/useCodevalancheChatAttachmentPreview"
      const canvas = document.createElement("canvas")
      canvas.width = 840
      canvas.height = 480
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "white"
      ctx.fillRect(0,0,840,480)
      ctx.font = "24px sans-serif"
      ctx.fillStyle = "#14463b"
      ctx.fillText("Order 108",18,36)
      ctx.fillText("Total $72",696,454)
      ctx.fillStyle = "#d9e8e4"
      ctx.fillRect(18,55,804,2)
      ctx.fillRect(18,408,804,2)
      ctx.fillStyle = "#253845"
      ctx.font = "18px sans-serif"
      for(let n = 0; n < 6; n++) {
        ctx.fillText("Item " + (n+1),18,99+55*n)
        ctx.fillText("$12",778,99+55*n)
      }
      const file = {kind:"image", fileName:"order.png", mimeType:"image/png", previewUrl:canvas.toDataURL()}
      function App(){
        const state = useCodevalancheChatAttachmentPreviewState()
        return <main className="p-6">
          <Chip {...file} imageChip title={file.fileName} onPreview={() => state.openAttachmentPreview(file)} />
          {state.previewAttachment && <Preview attachment={state.previewAttachment} zoom={state.attachmentPreviewZoom}
            zoomPercent={state.attachmentPreviewZoom * 100} onAdjustZoom={state.adjustAttachmentPreviewZoom} onClose={state.closeAttachmentPreview}/>}
        </main>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:960,height:680}, language:"en", theme:"light",
  })
  await page.emulateMedia({reducedMotion:"reduce"})
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder + "/deep-edges-" + n + ".png",animations:"disabled"})
  }
  const chip = page.getByRole("button",{name:"Preview order.png"})
  const image = page.getByRole("img",{name:"order.png"})
  const corner = (end:boolean) => image.evaluate((img,end) => {
    let area = img.parentElement
    while (area && getComputedStyle(area).overflowY !== "auto") area = area.parentElement
    if (!area) throw Error("No preview scroll area")
    area.scrollTo({left:end?area.scrollWidth:0,top:end?area.scrollHeight:0,behavior:"instant"})
    const r = img.getBoundingClientRect()
    const x = end ? r.right - 8 : r.left + 8
    const y = end ? r.bottom - 8 : r.top + 8
    return {visible:document.elementFromPoint(x,y) === img, width:r.width, x,y}
  },end)
  await chip.press("Enter")
  await image.evaluate(el => (el as HTMLImageElement).decode())
  const start = await corner(false)
  assert.ok(start.visible)
  await shot(1)
  for(const n of [125,150,175,200]){
    await page.getByRole("button",{name:"Zoom in",exact:true}).press("Enter")
    await page.getByText(n + "%",{exact:true}).waitFor()
  }
  await image.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
  const first = await corner(false)
  await shot(2)
  const last = await corner(true)
  await shot(3)
  await page.keyboard.press("Escape")
  await image.waitFor({state:"detached"})
  await chip.press("Space")
  await page.getByText("100%",{exact:true}).waitFor()
  await shot(4)
  assert.deepEqual(errors,[])
  assert.equal(first.width,2*start.width)
  assert.ok(last.visible,JSON.stringify(last))
  assert.ok(first.visible,JSON.stringify(first))
})
