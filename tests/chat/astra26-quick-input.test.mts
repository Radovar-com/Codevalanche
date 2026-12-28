import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS } from "../../lib/generated/contracts/desktop-host/window-events.ts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

for (const mode of ["drop", "composition"] as const) test("Quick Ask refuses an oversized " + mode + " without sending a clipped question", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheQuickAskSurface} from "@/app/studio/_components/CodevalancheQuickAskSurface"
      window.sent = []
      window.events = []
      for (const name of ["drop","compositionstart","compositionend","beforeinput","input"]) {
        document.addEventListener(name, e => {
          if (e.target.tagName === "TEXTAREA") window.events.push([name, e.inputType, e.data?.slice(-5), e.target.value.length])
        }, true)
      }
      window.fetch = () => { throw Error("Unexpected request") }
      createRoot(document.getElementById("root")).render(
        <CodevalancheQuickAskSurface as="main" className="h-screen w-screen"
          onSubmit={text => window.sent.push(text)} onDismiss={() => { throw Error("Unexpected dismissal") }}/>
      )
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:480,height:240}, language:"en", theme:"light",
  })
  const field = page.getByTestId("codevalanche-quick-ask-field")
  const shot = async (step: number) => {
    const id = (mode === "drop" ? 0 : 4) + step
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/quick-input-" + id + ".png"})
  }
  await field.focus()
  const limit = CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS
  const session = await page.context().newCDPSession(page)
  const value = mode === "drop" ? "27" : "東京"
  const insert = async () => {
    if (mode === "drop") {
      const box = await field.boundingBox()
      assert.ok(box)
      const data = {items:[{mimeType:"text/plain",data:value}],dragOperationsMask:1}
      for (const type of ["dragEnter","dragOver","drop"] as const) {
        await session.send("Input.dispatchDragEvent", {type, x:box.x + box.width - 35, y:box.y + box.height - 18, data})
      }
    } else {
      for (const text of ["と", "とうきょう"]) {
        await session.send("Input.imeSetComposition", {text, selectionStart:text.length, selectionEnd:text.length})
      }
      await session.send("Input.insertText", {text:value})
    }
  }
  const sent = () => page.evaluate(() => Reflect.get(window,"sent") as string[])
  const suffix = mode === "drop" ? "\nReview only invoice 1" : "\nTranslate into English: 京"
  const draft = "Item 123. ".repeat(Math.ceil(limit / 10)).slice(0, limit - suffix.length - (mode === "drop" ? 1 : 0)) + suffix
  await page.keyboard.insertText(draft)
  assert.ok(await field.inputValue() === draft)
  if (mode === "composition") await page.keyboard.press("Shift+ArrowLeft")
  const selection = () => field.evaluate(el => {
    const box = el as HTMLTextAreaElement
    return [document.activeElement === el, box.selectionStart, box.selectionEnd, box.selectionDirection]
  })
  const start = await selection()
  await shot(1)
  await insert()
  const edited = await field.inputValue()
  await shot(2)
  await page.keyboard.press("Enter")
  await shot(3)
  const events = await page.evaluate(() => Reflect.get(window,"events") as string[][])
  const attempts = await sent()
  t.diagnostic(JSON.stringify({events, visible:edited.slice(-28), sent:attempts.map(v => v.slice(-28))}))
  assert.deepEqual(errors, [])
  assert.ok(events.some(e => e[0] === (mode === "drop" ? "drop" : "compositionend")))
  assert.equal(attempts.length, 0, "Enter must not send a clipped or stale question")
  assert.ok(edited === draft && await field.inputValue() === draft, "the previous question stays intact")
  assert.deepEqual(await selection(), start)
  const alert = page.getByRole("alert")
  assert.ok(await alert.isVisible())
  assert.equal(await field.getAttribute("aria-describedby"), await alert.getAttribute("id"))
  assert.match(await alert.innerText(), /Limit reached/)
  assert.ok((await alert.innerText()).includes((limit + 1) + " / " + limit))
  await page.keyboard.press("Enter")
  assert.equal((await sent()).length, 0)

  // Free one character. The composition may be longer than its final two characters.
  await page.keyboard.press("Control+Home")
  await page.keyboard.press("Delete")
  assert.equal(await alert.count(), 0)
  await page.keyboard.press("Control+End")
  if (mode === "composition") await page.keyboard.press("Shift+ArrowLeft")
  await insert()
  await shot(4)
  const corrected = mode === "drop" ? draft.slice(1) + value : draft.slice(1,-1) + value
  assert.ok(await field.inputValue() === corrected, "the full correction fits exactly")
  assert.equal(await alert.count(), 0)
  await page.keyboard.press("Enter")
  const kept = await sent()
  assert.equal(kept.length, 1)
  assert.ok(kept[0] === corrected)
  assert.equal(await field.inputValue(), "")
  assert.deepEqual(errors, [])
})
