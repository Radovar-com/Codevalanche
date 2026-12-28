import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Terminal Find returns focus and clears the highlight on Escape from the field or a match button",async t=>{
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
      function Host(){
        const [visible,show]=React.useState(true)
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
  const next=page.getByRole("button",{name:"Next match"})
  async function shot(n:number){
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-terminal-"+n+".png",animations:"disabled"})
  }
  async function escape(n:number){
    await page.keyboard.press("Escape")
    await shot(n)
    return page.evaluate(()=>[document.querySelector('[role="search"]')===null,document.activeElement?.id,Reflect.get(window,"selected")])
  }
  await field.fill("error")
  assert.equal(await page.evaluate(()=>Reflect.get(window,"selected")),2)
  await shot(1)
  const fromField=await escape(2)
  await page.evaluate(()=>Reflect.get(window,"show")(true))
  await field.fill("error")
  await page.keyboard.press("Tab")
  assert.ok(await previous.evaluate(b=>document.activeElement===b))
  await page.keyboard.press("Enter")
  assert.equal(await page.evaluate(()=>Reflect.get(window,"selected")),1)
  await shot(3)
  await page.keyboard.press("Tab")
  assert.ok(await next.evaluate(b=>document.activeElement===b))
  await page.keyboard.press("Enter")
  assert.equal(await page.evaluate(()=>Reflect.get(window,"selected")),2)
  await shot(4)
  const fromButton=await escape(5)
  t.diagnostic(JSON.stringify({fromField,fromButton}))
  assert.deepEqual(errors,[])
  assert.deepEqual(fromField,[true,"output",null])
  assert.deepEqual(fromButton,[true,"output",null])
})
