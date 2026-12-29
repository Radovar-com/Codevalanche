import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Terminal Find keeps keyboard control when a matching line leaves the buffer during navigation",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioTerminalFindBar} from "@/app/studio/_components/CodevalancheStudioTerminalFindBar"
      window.fetch=()=>{throw Error("unexpected request")}
      const rows=["Checking navigation","Error in first label","Another error","Done"]
      const terminal={rows:8,buffer:{active:{length:rows.length,getLine:i=>rows[i]===undefined?undefined:{isWrapped:false,translateToString:()=>rows[i]}}},
        scrollToLine(){},select(col,row,len){window.selected=row},clearSelection(){window.selected=null},
        focus(){document.getElementById("output").focus()}}
      window.expire=()=>rows.splice(0,rows.length,"Compiling","Testing","Done")
      function Host(){
        const [visible,show]=React.useState(true)
        const [,render]=React.useState(0)
        window.update=()=>{window.expire();render(1)}
        window.show=show
        return <div className="relative h-screen bg-[var(--cv-bg)] text-[var(--cv-fg)]">
          <div className="pt-16 px-2 font-mono" id="output" role="region" aria-label="Output" tabIndex={-1}>
            {rows.map(text=><div key={text}>{text}</div>)}
          </div>
          {visible&&<CodevalancheStudioTerminalFindBar terminal={terminal} focusRequest={1} onClose={()=>show(false)}/>}
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"dark",viewport:{width:320,height:230},
  })
  const field=page.getByTestId("codevalanche-studio-pty-find-input")
  const previous=page.getByRole("button",{name:"Previous match"})
  const shot=async(n:number)=>{
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-find-"+n+".png",animations:"disabled"})
  }
  await field.fill("error")
  await page.keyboard.press("Tab")
  await shot(1)
  assert.ok(await previous.evaluate(b=>document.activeElement===b))
  await page.evaluate(()=>Reflect.get(window,"update")())
  await page.getByText("Compiling",{exact:true}).waitFor()
  await page.keyboard.press("Enter")
  await previous.waitFor({state:"detached"})
  await shot(2)
  const focused=await field.evaluate(el=>document.activeElement===el)
  assert.equal(await page.evaluate(()=>Reflect.get(window,"selected")),null)
  await page.keyboard.press("Control+a")
  await page.keyboard.type("done")
  await shot(3)
  const selected=await page.evaluate(()=>Reflect.get(window,"selected"))
  await page.keyboard.press("Escape")
  await shot(4)
  const closed=await page.locator("#output").evaluate(el=>document.activeElement===el&&!document.querySelector('[role="search"]'))
  t.diagnostic(JSON.stringify({focused,selected,closed}))
  assert.deepEqual(errors,[])
  assert.deepEqual({focused,selected,closed},{focused:true,selected:2,closed:true})
})
