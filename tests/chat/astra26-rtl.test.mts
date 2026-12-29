import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("each prompt aligns short lines to its own reading edge in either interface direction", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": "exports.useSearchParams=()=>new URLSearchParams()",
      "next/link": "exports.__esModule=true;exports.default='a'",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioVisualDock": "module.exports={}",
      "app/studio/_components/CodevalancheStudioHandoffDivider": "module.exports={}",
    },
    entry: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioUserMessageText as Message } from "@/app/studio/_components/CodevalancheStudioChatMessageView"
      createRoot(document.getElementById("root")).render(
        <main className="mx-auto max-w-2xl p-6">
          <Message body={"قارن المبيعات في آخر ثلاثة أشهر وأرسل ملخصًا لكل فرع.\\nالفرع 12"} />
          <Message body={"Compare sales over the past three months and summarize each branch.\\nBranch 12"} />
        </main>)
      window.__ready = true
    `,
  }), { viewport: { width: 960, height: 680 }, initialCss: await onboardingBrowserCss(), language: "en", theme: "light" })
  const paragraphs = page.locator(".cv-user-bubble > p")
  await paragraphs.nth(1).waitFor()
  const measure = () => paragraphs.evaluateAll(nodes => nodes.map(p => {
    const text = p.firstChild!
    const range = document.createRange()
    range.setStart(text, text.textContent!.lastIndexOf("\n") + 1)
    range.setEnd(text, text.textContent!.length)
    const line = range.getBoundingClientRect()
    const box = p.getBoundingClientRect()
    const direction = getComputedStyle(p).direction
    const gap = direction === "rtl" ? box.right - line.right : line.left - box.left
    return { direction, shortLine: line.width > 0 && line.width < box.width / 2, atStart: Math.abs(gap) <= 2 }
  }))
  const ltr = await measure()
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/rtl-1.png" })
  await page.evaluate(() => {
    document.documentElement.lang = "ar"
    document.documentElement.dir = "rtl"
  })
  const rtl = await measure()
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/rtl-2.png" })
  const expected = ["rtl", "ltr"].map(direction => ({ direction, shortLine: true, atStart: true }))
  assert.deepEqual(errors, [])
  assert.deepEqual({ ltr, rtl }, { ltr: expected, rtl: expected })
})
