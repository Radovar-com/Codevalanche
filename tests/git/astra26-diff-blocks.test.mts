import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("diff navigation names the block it jumps to, with matching shortcuts and tooltips", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioDiff } from "@/app/studio/_components/CodevalancheStudioDiff"
      // Two edits separated by unchanged context belong to the same first block.
      const patch = ["--- a/styles.css", "+++ b/styles.css", "@@ -10,7 +10,7 @@",
        " .sidebar {", "-  width: 280px;", "+  width: 320px;", "   display: flex;", "   flex-direction: column;",
        "-  padding: 8px;", "+  padding: 12px;", "   margin: 0;", " }", "@@ -52,2 +52,22 @@",
        " :root {", ...Array.from({length: 20}, (_, i) => "+  --space-" + (i+1) + ": " + (i+1)*2 + "px;"), " }"].join("\\n")
      const root = createRoot(document.getElementById("root"))
      window.showEmpty = () => root.render(<CodevalancheStudioDiff path="styles.css" patch=""/>)
      root.render(<CodevalancheStudioDiff path="styles.css" patch={patch}/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 490, height: 420 },
  })
  const viewport = page.getByTestId("studio-diff-viewport")
  const bar = page.locator(".cv-diff-toolbar")
  const previous = bar.getByRole("button", { name: /\(p\)$/ })
  const next = bar.getByRole("button", { name: /\(n\)$/ })
  assert.equal((await previous.boundingBox())!.y, (await next.boundingBox())!.y, "both directions on one line at 490px")
  const labels = await Promise.all([previous, next].map(async button => ({
    name: await button.innerText(), title: await button.getAttribute("title"),
  })))
  assert.equal(await viewport.getAttribute("aria-keyshortcuts"), "n p")
  assert.equal(await viewport.locator("[data-hunk]").count(), 2)
  assert.ok(await bar.evaluate(el => el.scrollWidth <= el.clientWidth))
  const checkBlock = async (index: number) => {
    const position = await viewport.evaluate((el, i) => {
      const row = el.querySelectorAll("[data-hunk]")[i]!
      return { focused: document.activeElement === el, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top }
    }, index)
    assert.ok(position.focused && Math.abs(position.offset) < 1, JSON.stringify(position))
  }
  await next.click()
  await checkBlock(0)
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-block-1.png"})
  await page.keyboard.press("n")
  await checkBlock(1)
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-block-2.png"})
  await previous.click()
  await checkBlock(0)
  await page.keyboard.press("p")
  await checkBlock(1)
  await page.getByRole("button", { name: "Side by side", exact: true }).click()
  await next.click()
  await checkBlock(0)
  await page.keyboard.press("n")
  await checkBlock(1)
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-block-3.png"})
  await page.evaluate(() => (window as typeof window & { showEmpty(): void }).showEmpty())
  await viewport.locator("[data-hunk]").first().waitFor({ state: "detached" })
  assert.ok(await previous.isDisabled() && await next.isDisabled())
  assert.deepEqual(errors, [])
  assert.deepEqual(labels, ["Previous block (p)", "Next block (n)"].map(name => ({ name, title: name })))
})
