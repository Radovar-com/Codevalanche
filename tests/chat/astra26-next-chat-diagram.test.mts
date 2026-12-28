import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a late PNG copy from the old diagram cannot mask a failed copy after the theme changed", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    stubsBySpec:{
      mermaid:`let dark
        exports.__esModule=true
        exports.default={
          initialize(options){dark=options.theme==="dark"},
          async render(){
            const fill=dark?"#1e293b":"#f1f5f9"
            const ink=dark?"#f1f5f9":"#1e293b"
            return {svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 112">'+
              '<rect width="360" height="112" rx="8" fill="'+fill+'"/>'+
              '<text x="60" y="62" fill="'+ink+'" font-size="18">Order → Review → Ship</text></svg>'}
          }
        }`,
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantLiveVisual} from "@/app/studio/_components/CodevalancheStudioAssistantLiveVisual"
      const code="flowchart LR; Order-->Review-->Ship"
      window.copies=[]
      window.ClipboardItem=class {static supports(type){return type==="image/png"} constructor(items){this.items=items}}
      Object.defineProperty(navigator,"clipboard",{value:{async write([item]){
        const png=await item.items["image/png"]
        const image=await createImageBitmap(png)
        const canvas=document.createElement("canvas")
        const ctx=canvas.getContext("2d")
        ctx.drawImage(image,0,0)
        image.close()
        window.copies.push([png.type,...ctx.getImageData(20,20,1,1).data])
        if(window.copies.length===1) return new Promise(resolve=>{window.finishFirst=resolve})
        if(window.copies.length===2) throw new Error("Write refused")
      }}})
      createRoot(document.getElementById("root")).render(
        <main className="mx-auto max-w-2xl p-4">
          <button type="button" onClick={()=>document.documentElement.classList.toggle("dark")}>Switch theme</button>
          <article className="cv-agent-response cv-response-body">
            <CodevalancheStudioAssistantLiveVisual className="language-mermaid" complete code={code}>
              <code>{code}</code>
            </CodevalancheStudioAssistantLiveVisual>
          </article>
        </main>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:680,height:360},language:"en",theme:"light",
  })
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/next-chat-diagram-"+n+".png",animations:"disabled"})
  }
  const diagram=page.getByTestId("studio-mermaid")
  const copy=diagram.getByRole("button",{name:"Copy as image"})
  const image=page.getByTestId("studio-mermaid-image")
  await image.waitFor()
  const before=await image.getAttribute("src")
  await shot(1)
  await copy.press("Enter")
  await page.waitForFunction(()=>typeof (window as any).finishFirst==="function")
  await page.getByRole("button",{name:"Switch theme"}).click()
  await page.waitForFunction(src=>{
    const img=document.querySelector<HTMLImageElement>('[data-testid="studio-mermaid-image"]')
    return img?.complete && img.naturalWidth>0 && img.src!==src
  },before)
  await copy.press("Enter")
  const status=diagram.locator('[aria-live="polite"]')
  await status.filter({hasText:"The image could not be copied."}).waitFor()
  await shot(2)
  const refusal=await status.innerText()
  await page.evaluate(async()=>{
    ;(window as any).finishFirst()
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  })
  await shot(3)
  const afterLateSuccess=await status.innerText()
  await copy.click()
  await page.waitForFunction(()=>(window as any).copies.length===3)
  await status.filter({hasText:"Image copied"}).waitFor()
  await shot(4)
  const writes:string[][]=await page.evaluate(()=>(window as any).copies)
  assert.equal(writes.length,3)
  assert.deepEqual(writes.map(item=>item[0]),["image/png","image/png","image/png"])
  assert.notDeepEqual(writes[0],writes[1])
  assert.deepEqual(writes[1],writes[2])
  assert.deepEqual(errors,[])
  assert.equal(afterLateSuccess,refusal)
})
