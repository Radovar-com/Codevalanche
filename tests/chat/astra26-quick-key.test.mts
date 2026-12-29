import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS } from "../../lib/generated/contracts/desktop-host/window-events.ts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Quick Ask does not send the old number when the last keystroke cannot fit", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheQuickAskSurface} from "@/app/studio/_components/CodevalancheQuickAskSurface"
      window.sent = []
      window.fetch = () => { throw Error("Unexpected request") }
      createRoot(document.getElementById("root")).render(
        <CodevalancheQuickAskSurface as="main" className="h-screen w-screen"
          onSubmit={text => window.sent.push(text)} onDismiss={() => { throw Error("Unexpected dismissal") }}/>
      )
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: { width: 480, height: 240 }, language: "en", theme: "light",
  })
  const field = page.getByTestId("codevalanche-quick-ask-field")
  const shot = async (step: number) => {
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/quick-key-" + step + ".png"})
  }
  const sent = () => page.evaluate(() => Reflect.get(window, "sent") as string[])
  await field.focus()
  const limit = CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS
  const suffix = "\nReview only invoice 12"
  const draft = "Item 123. ".repeat(Math.ceil(limit / 10)).slice(0, limit - suffix.length) + suffix
  await page.keyboard.insertText(draft)
  assert.ok(await field.inputValue() === draft)
  await shot(1)
  await page.keyboard.press("7")
  const beforeEnter = await field.inputValue()
  await shot(2)
  await page.keyboard.press("Enter")
  await shot(3)
  const submitted = await sent()
  t.diagnostic(JSON.stringify({limit, attempted: limit + 1, visible: beforeEnter.slice(-24), sent: submitted.map(s => s.slice(-24))}))
  assert.deepEqual(errors, [])
  assert.equal(submitted.length, 0, "Enter must not send invoice 12 when the user typed 127")
  assert.ok(await field.inputValue() === draft)
  const alert = page.getByRole("alert")
  assert.ok(await alert.isVisible())
  assert.ok((await alert.innerText()).includes((limit + 1) + " / " + limit))
  assert.deepEqual(await field.evaluate(node => {
    const input = node as HTMLTextAreaElement
    return [document.activeElement === input, input.selectionStart, input.selectionEnd]
  }), [true, limit, limit])
  // Free one character in the body, then finish the intended number.
  await page.keyboard.press("Control+Home")
  await page.keyboard.press("Delete")
  assert.equal(await alert.count(), 0)
  await page.keyboard.press("Control+End")
  await page.keyboard.press("7")
  await shot(4)
  await page.keyboard.press("Enter")
  const recovered = await sent()
  assert.equal(recovered.length, 1)
  assert.ok(recovered[0] === draft.slice(1) + "7")
  assert.equal(await field.inputValue(), "")
  assert.deepEqual(errors, [])
})
