import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the same session can reopen an unchanged draft at the saved selection without sharing it", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioComposerTextarea as Editor } from "@/app/studio/_components/CodevalancheStudioComposerTextarea"
      const root = createRoot(document.getElementById("root"))
      const owners = [{current:null},{current:null}]
      const noop = () => {}
      const handlers = {current:{ syncAgentPromptFromTextarea:noop, setSlashCommandTriggerFromTextarea:noop, handleComposerKeyDown:noop,
        onChangeAgentPrompt:text=>window.show(text,window.owner) }}
      window.show = (value,owner) => {
        window.owner = owner
        root.render(<main className="p-8"><button>Atlas</button>
          {value !== null && <Editor label="Draft" inputRef={owners[owner]} handlersRef={handlers} readOnlyReason={null} value={value}
            predictionContext={{scope:'["atlas","copy"]',running:true,facts:{},blocked:true}} />}</main>)
      }
      window.show("Review the old file",0)
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {initialCss: await onboardingBrowserCss(),viewport:{width:960,height:680}})
  const field = page.getByLabel("Draft")
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/remount-" + n + ".png"})
  }
  async function show(text:string|null, owner=0) {
    await page.evaluate(({text,owner})=>Reflect.get(window,"show")(text,owner), {text,owner})
    if (text === null) await field.waitFor({state:"detached"})
    else await page.waitForFunction(value=>document.querySelector("textarea")?.value === value,text)
  }
  async function select() {
    await field.focus()
    await field.evaluate(node=>(node as HTMLTextAreaElement).setSelectionRange(11,14,"backward"))
    await page.waitForFunction(()=>document.getSelection()?.toString()==="old")
    await field.press("Shift+Tab")
  }
  const text = "Review the old file"
  await select()
  await page.keyboard.press("Tab")
  await shot(1)
  await field.press("Shift+Tab")
  await show(null)
  await show(text,1)
  await page.keyboard.press("Tab")
  await page.keyboard.type("!")
  assert.ok([text+"!","!"+text].includes(await field.inputValue()), "another editor cannot inherit the selection")
  await field.press("Shift+Tab")
  await show(null,1)
  await show("")
  await show(text)
  assert.equal(await page.getByText("Atlas").evaluate(n=>n===document.activeElement),true)
  await page.keyboard.press("Tab")
  await shot(2)
  const direction = await field.evaluate(n=>(n as HTMLTextAreaElement).selectionDirection)
  await page.keyboard.type("new")
  await shot(3)
  const result = await field.inputValue()
  await show(text)
  await select()
  await show(null)
  await show("Review the new file")
  await page.keyboard.press("Tab")
  await page.keyboard.type(".")
  const changed = await field.inputValue()
  assert.deepEqual(errors,[])
  assert.deepEqual({direction,result,changed},{direction:"backward",result:"Review the new file",changed:"Review the new file."})
})
