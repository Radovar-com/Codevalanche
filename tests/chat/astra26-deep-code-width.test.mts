import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("untagged multiline fences use the same reading width as tagged code, and wider lines scroll locally", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec:{
      "next/link":"const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      mermaid:"exports.__esModule=true;exports.default={initialize(){},render:async()=>({svg:''})};",
    },
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChangedFilesCard":"exports.isAssistantDocumentLink=()=>false;exports.extractAssistantLinkText=()=>''",
      "app/studio/_components/codevalancheStudioLocalLinkOpen":"exports.openCodevalancheStudioLocalLink=()=>{}",
    },
    entry:`
      import {useState} from "react"
      import {createRoot} from "react-dom/client"
      import {AssistantMessageBody} from "@/app/studio/_components/CodevalancheStudioChatMessageBody"
      Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text}}})
      function Page(){
        const [project,setProject] = useState("North")
        const count = project==="North" ? 88 : 48
        const data = ["Invoice status", "Order 10483".padEnd(count-5,".")+" PAID", "Order 10972".padEnd(count-5,".")+" OPEN"].join("\\n")
        const wide = "Order 20470".padEnd(134,".")+" REVIEW"
        const body = [project+" · Check the totals.", "~~~\\n"+data+"\\n~~~","~~~text\\n"+data+"\\n~~~",
          "~~~text\\n"+wide+"\\n~~~","~~~\\n"+wide+"\\n~~~","~~~\\nnpm start\\n~~~"].join("\\n\\n")
        return <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) 260px"}}>
          <main className="min-w-0 p-4">
            <article key={project} style={{maxWidth:680,marginInline:"auto"}}>
              <AssistantMessageBody messageId={project} body={body} workspaceId={project}
                conversationId="chat" workspaceRoot={null} statusPresentation={{status:null}}/>
            </article>
          </main>
          <aside className="flex flex-col gap-2 border-s p-4">
            {["North","South"].map(p=><button key={p} type="button" className="rounded border p-2 aria-pressed:font-bold"
              aria-pressed={p===project} onClick={()=>setProject(p)}>{p}</button>)}
          </aside>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Page/>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:1160,height:500},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-code-width-"+n+".png",animations:"disabled"})
  }
  const codes = page.locator("code.cv-agent-code")
  const frames = page.locator(".cv-agent-code-block")
  const observations = []
  for(const index of [0,1]){
    if(index){
      await page.setViewportSize({width:682,height:540})
      await page.getByRole("button",{name:"South"}).press("Enter")
      await page.getByText("South · Check the totals.").waitFor()
    }
    await codes.nth(2).waitFor()
    await shot(index*3+1)
    assert.equal(await frames.first().locator(".cv-agent-code-label").count(),0)
    assert.equal(await frames.nth(1).locator(".cv-agent-code-label").count(),1)
    assert.equal(await codes.first().textContent(),await codes.nth(1).textContent())
    const readings = await codes.evaluateAll(nodes=>nodes.map(el=>({
      width:el.clientWidth,overflow:el.scrollWidth-el.clientWidth,
    })))
    t.diagnostic(JSON.stringify(readings))
    observations.push(readings[0],readings[1])
    assert.ok(readings[2]!.overflow>0)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector("article")!.getBoundingClientRect().width <= 680))
    const copy = frames.first().locator(".cv-agent-code-copy")
    await copy.press("Enter")
    await copy.locator("xpath=self::*[@data-copied='true']").waitFor()
    assert.equal(await page.evaluate(()=>(window as any).copied),await codes.first().textContent())
    const wide = frames.nth(2)
    await wide.locator(".cv-agent-code-copy").press("Tab")
    assert.ok(await codes.nth(2).evaluate(el=>el===document.activeElement))
    await page.keyboard.press("ArrowRight")
    await page.waitForFunction(()=>document.querySelectorAll("code.cv-agent-code")[2]!.scrollLeft>0)
    await shot(index*3+2)
    await wide.locator(".cv-agent-code-wrap").press("Enter")
    await shot(index*3+3)
    assert.ok(await codes.nth(2).evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    const single = frames.nth(3)
    assert.equal(await single.locator(".cv-agent-code-label").count(),0)
    assert.equal(await codes.nth(3).textContent(),await codes.nth(2).textContent())
    assert.ok(readings[3]!.overflow>0)
    await single.locator(".cv-agent-code-copy").press("Tab")
    assert.ok(await codes.nth(3).evaluate(el=>el===document.activeElement))
    await page.keyboard.press("ArrowRight")
    await page.waitForFunction(()=>document.querySelectorAll("code.cv-agent-code")[3]!.scrollLeft>0)
    await single.locator(".cv-agent-code-wrap").press("Enter")
    assert.ok(await codes.nth(3).evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    await single.locator(".cv-agent-code-copy").press("Enter")
    await single.locator("[data-copied=true]").waitFor()
    assert.equal(await page.evaluate(()=>(window as any).copied),await codes.nth(3).textContent())
    assert.ok(await frames.nth(4).evaluate(el=>{
      const code=el.querySelector("code")!.getBoundingClientRect()
      const tools=el.querySelector(".cv-agent-code-tools")!.getBoundingClientRect()
      return code.right<=tools.left && code.top<tools.bottom && code.bottom>tools.top
    }),"a short command and its tools still share a single row")
    await shot(7+index)
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(observations.map(r=>r!.overflow),[0,0,0,0],"the same data fits with or without a language label")
  for(const i of [0,2]) assert.ok(observations[i]!.width >= observations[i+1]!.width-1)
})
