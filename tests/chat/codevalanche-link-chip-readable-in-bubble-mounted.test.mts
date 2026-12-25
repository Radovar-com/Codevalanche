import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/** WCAG contrast of the chip's words on what is painted behind them, both read from the pixels' own colors. */
for (const theme of ["light", "dark"] as const) {
  test(`the name of a page in a sent message can be read in the ${theme} bubble`, async t => {
    const { page, errors } = await mountMotionRegression(t, {
      stubsBySpec: { "next/navigation": "exports.useSearchParams=()=>new URLSearchParams();" }, entry: `
      window.fetch=()=>Promise.resolve(Response.json({ok:false},{status:200}));
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheConversationLinkChip} from '@/app/studio/_components/CodevalancheConversationLinkChip';
      document.documentElement.dataset.studioPalette='preset';
      document.documentElement.style.setProperty('--cv-palette-bubble','rgb(34, 34, 38)');
      document.documentElement.style.setProperty('--cv-palette-bubble-ink','rgb(255, 255, 255)');
      createRoot(document.getElementById('root')).render(<div className="cv-user-bubble"><p>Change the title - page: <CodevalancheConversationLinkChip title="Quarterly report" conversationId="cwc_1"/></p></div>);window.__ready=true;
    ` }, { theme })
    t.after(() => assert.deepEqual(errors, []))
    const contrast = await page.locator(".cv-user-bubble p > *").first().evaluate((chip: Element) => {
      const pen = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!
      const luminance = () => {
        const [r, g, b] = Array.from(pen.getImageData(0, 0, 1, 1).data).map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
      }
      const paint = (color: string) => { pen.fillStyle = color; pen.fillRect(0, 0, 1, 1) }
      paint(getComputedStyle(chip.closest(".cv-user-bubble")!).backgroundColor)
      paint(getComputedStyle(chip).backgroundColor)
      const behind = luminance()
      paint(getComputedStyle(chip).color)
      const words = luminance()
      return (Math.max(behind, words) + 0.05) / (Math.min(behind, words) + 0.05)
    })
    assert.ok(contrast >= 4.5, `contrast ${contrast.toFixed(2)}`)
  })
}
