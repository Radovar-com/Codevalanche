import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS } from "../../lib/generated/contracts/desktop-host/window-events.ts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Quick Ask never submits only the prefix of a long insertion, even when Enter follows immediately", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheQuickAskSurface} from "@/app/studio/_components/CodevalancheQuickAskSurface"
      const lab = window.lab = {submitted:[],dismissed:0}
      window.fetch = () => { throw Error("Quick Ask must not use a transport in this fixture") }
      createRoot(document.getElementById("root")).render(
        <CodevalancheQuickAskSurface as="main" className="h-screen w-screen"
          onSubmit={text=>lab.submitted.push(text)} onDismiss={()=>lab.dismissed++}/>
      )
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:480,height:240}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(5000)
  const field = page.getByTestId("codevalanche-quick-ask-field")
  const shot = async (id:string) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/quick-ask-" + id + ".png"})
  }
  const lab = () => page.evaluate(() => Reflect.get(window,"lab") as {submitted:string[],dismissed:number})
  const press = (key:string) => page.keyboard.press(key)
  // No clipboard access. Simulate the cancellable paste event, then let
  // Chromium perform the default text insertion only if the page allowed it.
  const insert = async (text:string) => {
    const allowed = await field.evaluate((node,value) => {
      const transfer = new DataTransfer()
      transfer.setData("text/plain",value)
      return node.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:transfer}))
    }, text)
    if (allowed) await page.keyboard.insertText(text)
    return allowed
  }

  await field.waitFor()
  await press("Tab")
  assert.equal(await field.evaluate(el => el === document.activeElement),true)
  await press("Enter")
  await page.keyboard.type("Review src/styles.css")
  await press("Shift+Enter")
  await page.keyboard.insertText("العنوان؟")
  const normal = "Review src/styles.css\nالعنوان؟"
  assert.equal(await field.inputValue(),normal)
  for (const key of ["Enter","Escape"]) await field.dispatchEvent("keydown",{key,isComposing:true,bubbles:true,cancelable:true})
  assert.deepEqual(await lab(),{submitted:[],dismissed:0})
  assert.equal(await field.inputValue(),normal)
  await shot("01-multiline")
  await press("Escape")
  assert.deepEqual(await lab(),{submitted:[],dismissed:1})
  assert.equal(await field.inputValue(),normal)
  await press("Enter")
  await press("Enter")
  assert.deepEqual(await lab(),{submitted:[normal],dismissed:1})
  assert.equal(await field.inputValue(),"")

  const limit = CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS
  const prefix = "Review the following draft. "
  const boundary = " END OF DRAFT."
  assert.ok(limit > prefix.length + boundary.length, "use the real field's declared limit")
  const body = "Item 123. ".repeat(Math.ceil(limit / 10)).slice(0,limit-prefix.length-boundary.length)
  const exact = prefix + body + boundary
  assert.equal(exact.length,limit)
  await insert(exact)
  assert.equal(await field.inputValue(),exact)
  await shot("02-full")
  await press("Enter")
  assert.deepEqual((await lab()).submitted.map(text=>text.length),[normal.length,limit])
  assert.ok((await lab()).submitted[1]===exact,"an insertion at the limit is sent intact")
  assert.equal(await field.inputValue(),"")

  // The missing suffix changes the request. Record the text at both boundaries
  // without printing a full large body in TAP diagnostics.
  const important = " Summarize only the final paragraph."
  const requested = exact + important
  const allowed = await insert(requested)
  const captured = await field.inputValue()
  await shot("03-over-limit")
  await press("Enter")
  const {submitted,dismissed} = await lab()
  await shot("04-after-enter")
  t.diagnostic(JSON.stringify({limit,allowed,requested:requested.length,captured:captured.length,
    capturedTail:captured.slice(-45),sent:submitted.slice(2).map(text=>({length:text.length,tail:text.slice(-45)}))}))
  assert.deepEqual(errors,[])
  assert.equal(dismissed,1)
  assert.ok(submitted.length === 2 || (submitted.length === 3 && submitted[2] === requested),
    "Enter must not submit an incomplete question after an oversized insertion")
  assert.equal(allowed,false)
  assert.equal(captured,"")
  const alert = page.getByRole("alert")
  await alert.waitFor()
  assert.match(await alert.innerText(),/Limit reached/)
  assert.ok((await alert.innerText()).includes(requested.length+" / "+limit))

  const draft = "Review OLD only."
  await page.keyboard.type(draft)
  await alert.waitFor({state:"detached"})
  await press("Home")
  for (let i=0;i<10;i++) await press("ArrowRight")
  for (let i=0;i<3;i++) await press("Shift+ArrowLeft")
  const selection = () => field.evaluate(el => {
    const box=el as HTMLTextAreaElement
    return [box.selectionStart,box.selectionEnd,box.selectionDirection,box===document.activeElement]
  })
  assert.deepEqual(await selection(),[7,10,"backward",true])
  const room = limit - (draft.length - 3)
  const replacement = "a".repeat(room - 3) + "\r\nOK"
  assert.equal(await insert(replacement+"!"),false,"one character beyond the replacement budget")
  await press("Enter")
  await press("Enter")
  assert.equal((await lab()).submitted.length,2,"neither Enter sends the old draft")
  assert.equal(await field.inputValue(),draft)
  assert.deepEqual(await selection(),[7,10,"backward",true])
  await alert.waitFor()
  await shot("05-draft-preserved")

  // The paste handler sees Windows line endings. The edit a textarea receives
  // has one LF and replaces the selected three characters, exactly at the cap.
  const accepted = await field.evaluate((node,value) => {
    const transfer = new DataTransfer()
    transfer.setData("text/plain",value)
    return node.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:transfer}))
  }, replacement)
  assert.ok(accepted,"CRLF counts as one newline in the textarea")
  const normalized = replacement.replace(/\r\n/g,"\n")
  await page.keyboard.insertText(normalized)
  await alert.waitFor({state:"detached"})
  const expected = draft.slice(0,7) + normalized + draft.slice(10)
  assert.equal(expected.length,limit)
  assert.ok((await field.inputValue())===expected,"both sides of the selection survive the new edit")
  await shot("06-draft-corrected")
  await press("Enter")
  const recovered=await lab()
  assert.equal(recovered.submitted.length,3)
  assert.ok(recovered.submitted[2]===expected,"only the corrected draft leaves")
  assert.equal(await field.inputValue(),"")
  assert.deepEqual(errors,[])
})

test("Guest quick keeps Enter and Escape with the IME until an ordinary key is pressed", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheQuickAskSurface} from "@/app/studio/_components/CodevalancheQuickAskSurface"
      const lab = window.lab = {submitted:[],dismissed:0}
      window.fetch = () => { throw Error("Quick Ask must not use a transport in this fixture") }
      createRoot(document.getElementById("root")).render(
        <CodevalancheQuickAskSurface as="main" className="h-screen w-screen"
          onSubmit={text=>lab.submitted.push(text)} onDismiss={()=>lab.dismissed++}/>
      )
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:480,height:240}, language:"en", theme:"light",
  })
  const field = page.getByTestId("codevalanche-quick-ask-field")
  const lab = () => page.evaluate(() => Reflect.get(window,"lab") as {submitted:string[],dismissed:number})
  const shot = async (n:number) => {
    if (getEnvironment().ASTRA_SHOTS) await page.screenshot({path:getEnvironment().ASTRA_SHOTS+'/next-quickime-'+n+'.png',animations:"disabled"})
  }
  const draft = "Translate 東京"
  const observed = []
  // Independent drafts keep an unexpected submit from masking the next case.
  for (const [isComposing,keyCode] of [[false,229],[true,13]] as const) {
    for (const key of ["Enter","Escape"]) {
      await field.fill(draft)
      const before = await lab()
      const event = await field.evaluate((node,init) => {
        const down = new KeyboardEvent("keydown",{...init,bubbles:true,cancelable:true})
        node.dispatchEvent(down)
        return {key:down.key,isComposing:down.isComposing,keyCode:down.keyCode,prevented:down.defaultPrevented}
      },{key,isComposing,keyCode})
      await shot(observed.length+1)
      const after = await lab()
      observed.push({...event,value:await field.inputValue(),focused:await field.evaluate(node=>node===document.activeElement),
        sent:after.submitted.slice(before.submitted.length),dismissed:after.dismissed-before.dismissed})
    }
  }

  await field.fill(draft)
  await page.keyboard.press("Control+End")
  const before = await lab()
  await page.keyboard.press("Shift+Enter")
  await page.keyboard.insertText("into English")
  const multiline = await field.inputValue()
  const afterShift = await lab()
  await shot(5)
  await page.keyboard.press("Escape")
  const afterEscape = await lab()
  const retained = await field.inputValue()
  await shot(6)
  await page.keyboard.press("Enter")
  const afterEnter = await lab()
  const cleared = await field.inputValue()
  await shot(7)

  t.diagnostic(JSON.stringify({observed,multiline,afterShift,afterEscape,afterEnter,cleared}))
  assert.deepEqual(errors,[])
  const expected = draft+"\ninto English"
  assert.equal(multiline,expected)
  assert.deepEqual(afterShift,before)
  assert.equal(retained,expected)
  assert.deepEqual(afterEscape,{submitted:before.submitted,dismissed:before.dismissed+1})
  assert.deepEqual(afterEnter,{submitted:[...before.submitted,expected],dismissed:before.dismissed+1})
  assert.equal(cleared,"")
  const kept = {prevented:false,value:draft,focused:true,sent:[],dismissed:0}
  assert.deepEqual(observed,[
    {key:"Enter",isComposing:false,keyCode:229,...kept},
    {key:"Escape",isComposing:false,keyCode:229,...kept},
    {key:"Enter",isComposing:true,keyCode:13,...kept},
    {key:"Escape",isComposing:true,keyCode:13,...kept},
  ])
})
