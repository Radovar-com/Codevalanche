import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * The handoff and provider marks use the conversation icon slot. The arrow
 * between providers uses the small slot. Measure both in the real Studio CSS.
 */
for (const theme of ["light", "dark"] as const) test(`${theme}: the handoff line draws its four marks at their conversation icon sizes`, async t => {
  const { page, errors } = await mountMotionRegression(t, {
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioHandoffDivider} from '@/app/studio/_components/CodevalancheStudioHandoffDivider';
      createRoot(document.getElementById('root')).render(<main data-testid="pane" style={{padding:16,width:640,background:'var(--ui-bg-page)'}}>
        <p style={{margin:'0 0 16px'}}>Fixed the login form.</p>
        <CodevalancheStudioHandoffDivider divider={{label:'Context handoff',fromLabel:'Claude Opus 5.5',fromDriver:'anthropic',toLabel:'GPT-5.5',toDriver:'codex'}}/>
        <p style={{margin:0}}>Continue with the tests.</p>
      </main>);window.__ready=true;
    `,
  }, { viewport: { width: 680, height: 160 }, theme })
  const divider = page.getByTestId("studio-chat-handoff-divider")
  await divider.waitFor()
  const icons = await divider.locator("svg").evaluateAll(elements => elements.map(icon => {
    const box = icon.getBoundingClientRect()
    return {
      name: icon.getAttribute("data-app-icon") ?? icon.getAttribute("data-provider-driver"),
      width: Math.round(box.width),
      height: Math.round(box.height),
    }
  }))
  const { standard, small } = await divider.evaluate(element => {
    const probe = document.createElement("span")
    probe.style.position = "absolute"
    probe.style.visibility = "hidden"
    element.append(probe)
    const sizeOf = (token: string) => {
      probe.style.width = "var(" + token + ")"
      return Math.round(probe.getBoundingClientRect().width)
    }
    const result = { standard: sizeOf("--cv-icon"), small: sizeOf("--cv-icon-sm") }
    probe.remove()
    return result
  })
  const shots = process.env.HANDOFF_SCREENSHOTS
  if (shots) await page.getByTestId("pane").screenshot({ path: `${shots}/handoff-divider-${theme}.png` })
  assert.ok(small > 0 && standard > small, "both icon slots must resolve")
  assert.deepEqual(icons, [
    { name: "ArrowLeftRight", width: standard, height: standard },
    { name: "anthropic", width: standard, height: standard },
    { name: "ArrowRight", width: small, height: small },
    { name: "codex", width: standard, height: standard },
  ])
  assert.deepEqual(errors, [])
})
