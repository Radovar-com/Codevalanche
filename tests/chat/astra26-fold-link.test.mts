import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Tab never strands a conversation link under a folded prompt's fade", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": "exports.useSearchParams=()=>new URLSearchParams('workspaceId=reports')",
      "next/link": "exports.__esModule=true;exports.default='a'",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioVisualDock": "module.exports={}",
      "app/studio/_components/CodevalancheStudioHandoffDivider": "module.exports={}",
    },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioUserMessageText as Message} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
      const prompt = ["Review the monthly reports:", ...Array.from({length:12},(_,i) => "Sales · month " + (i + 1)),
        "Compare with [Annual report](codevalanche://conversation/year-2026)"].join("\\n")
      createRoot(document.getElementById("root")).render(
        <main className="mx-auto max-w-2xl p-6"><Message body={prompt}/></main>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:960,height:680}, language:"en", theme:"light",
  })
  const shot = async (step:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/fold-link-" + step + ".png"})
  }
  const link = page.getByRole("link",{name:"Annual report"})
  const toggle = page.getByTestId("studio-user-message-fold-toggle")
  const text = page.getByTestId("studio-user-message-foldable")
  await link.waitFor()
  assert.equal(await toggle.getAttribute("aria-expanded"), "false")
  assert.equal(await text.evaluate(el => el.scrollTop), 0)
  await shot(1)
  await page.keyboard.press("Tab")
  await shot(2)
  const focus = await link.evaluate(el => {
    const p = el.closest("p")!
    const area = p.getBoundingClientRect()
    const chip = el.getBoundingClientRect()
    const fade = getComputedStyle(p).maskImage !== "none"
    return { focused: el === document.activeElement, top: p.scrollTop,
      readable: chip.top >= Math.max(area.top,0) && chip.bottom <= Math.min(innerHeight, area.bottom - (fade ? area.height / 4 : 0)) }
  })
  await page.keyboard.press("Tab")
  await shot(3)
  const reachedToggle = await toggle.evaluate(el => el === document.activeElement)
  const displaced = await text.evaluate(el => el.scrollTop)
  t.diagnostic(JSON.stringify({focus, reachedToggle, displaced}))
  assert.deepEqual(errors, [])
  assert.ok(focus.focused && reachedToggle, "Tab reaches the link and then the original fold button")
  assert.ok(focus.readable && !displaced, "the focused link must be readable and the prompt must not stay internally scrolled")
  await page.keyboard.press("Enter")
  assert.equal(await toggle.getAttribute("aria-expanded"), "false")
  assert.equal(await text.evaluate(el => el.scrollTop), 0)
  await shot(4)
  await page.keyboard.press("Space")
  assert.equal(await toggle.getAttribute("aria-expanded"), "true")
  await page.keyboard.press("Space")
  assert.equal(await toggle.getAttribute("aria-expanded"), "false")
  assert.equal(await text.evaluate(el => el.scrollTop), 0)
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true)
  assert.deepEqual(errors, [])
})
