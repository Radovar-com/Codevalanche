import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"

test("returning to an unchanged draft restores its own selection without taking focus", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioComposerTextarea as Editor } from "@/app/studio/_components/CodevalancheStudioComposerTextarea"
      const root = createRoot(document.getElementById("root"))
      const field = { current:null }
      const noop = () => {}
      const handlers = {current:{ syncAgentPromptFromTextarea:noop, setSlashCommandTriggerFromTextarea:noop, handleComposerKeyDown:noop,
        onChangeAgentPrompt:text=>window.visit(window.current,text) }}
      window.visit = (scope,value) => {
        window.current = scope
        root.render(<main className="p-8"><button>Outside</button>
          <Editor label={scope} inputRef={field} handlersRef={handlers} readOnlyReason={null} value={value}
            predictionContext={{scope,running:true,facts:{},blocked:true}} /></main>)
      }
      window.visit("A","Read this first")
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {initialCss: await onboardingBrowserCss()})
  const field = page.locator("textarea")
  const visit = async (id:string, value:string) => {
    await page.evaluate(([key, text]) => (window as any).visit(key,text), [id,value])
    await page.getByLabel(id,{exact:true}).waitFor()
  }
  await field.focus()
  await field.press("Home")
  await field.press("Shift+End")
  await field.evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(5,9,"backward"))
  await page.waitForFunction(() => document.getSelection()?.toString() === "this")
  await visit("Twin","Read this first")
  await page.keyboard.press("z")
  const twin = await field.inputValue()
  await visit("B","Another draft")
  await field.press("Home")
  await page.getByText("Outside").focus()
  await visit("A","")
  await visit("A","Read this first")
  assert.equal(await page.getByText("Outside").evaluate(n => n===document.activeElement),true)
  await field.focus()
  const direction = await field.evaluate(n => (n as HTMLTextAreaElement).selectionDirection)
  await page.keyboard.press("x")
  const typed = await field.inputValue()
  await visit("B","Changed elsewhere")
  await page.keyboard.press("y")
  assert.equal(await field.inputValue(),"Changed elsewherey")
  assert.deepEqual(errors,[])
  assert.equal(twin, "Read this firstz", "the other draft must not inherit the selection")
  assert.deepEqual({direction, typed},{direction:"backward",typed:"Read x first"})
})
