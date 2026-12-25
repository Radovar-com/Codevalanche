// N38: "Show more" under a long message of the owner can be read on the light theme (4.5:1 at least), with the colours
// the app applies when it is first installed.
// Control: the message above it, on the same bubble, passes.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("probe_n38: Show more has enough contrast on the light theme", async t => {
  const { page } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioChatMessageView as View,CodevalancheStudioUserMessageText as Words}from'@/app/studio/_components/CodevalancheStudioChatMessageView';
      import{applyCodevalancheAppearanceState as apply,readCodevalanchePersistedAppearanceState as install}from'@/lib/ui/codevalancheAppearanceRuntime';
      apply({state:install(null),systemDark:false,variant:'light'},document.documentElement);
      createRoot(document.getElementById('root')).render(<main className="cv-visual-chat" style={{width:640,padding:16,background:'var(--cv-bg)'}}><View messageId="m1" role="user"><Words body={Array.from({length:14},(_,i)=>'Line '+i+' of a long message').join('\\n')}/></View></main>);window.__ready=true;`,
  }, { viewport: { width: 760, height: 700 }, theme: "light", direction: "ltr", language: "en" })
  const more = page.getByTestId("studio-user-message-fold-toggle")
  await more.waitFor()
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"))
  const contrast = (id: string): Promise<number> => page.getByTestId(id).evaluate((node: Element) => {
    // The browser itself mixes the colours, so any colour notation and transparency are right.
    const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!
    const chain: Element[] = []
    for (let at: Element | null = node; at; at = at.parentElement) chain.unshift(at)
    context.fillStyle = "#fff"; context.fillRect(0, 0, 1, 1)
    for (const at of chain) { context.fillStyle = getComputedStyle(at).backgroundColor; context.fillRect(0, 0, 1, 1) }
    const light = () => { const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! }
    const behind = light()
    context.fillStyle = getComputedStyle(node).color; context.fillRect(0, 0, 1, 1)
    const text = light()
    return Math.round(100 * (Math.max(behind, text) + 0.05) / (Math.min(behind, text) + 0.05)) / 100
  })
  assert.ok(await contrast("studio-user-message-foldable") >= 4.5, "control: the message itself is readable")
  const measured = await contrast("studio-user-message-fold-toggle")
  assert.ok(measured >= 4.5, `Show more: ${measured}:1, 4.5:1 is the least`)
})
