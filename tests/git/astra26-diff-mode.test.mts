import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("choosing the current diff layout keeps the expanded lines and reading position in both layouts", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioDiff } from "@/app/studio/_components/CodevalancheStudioDiff"
      const tokens = Array.from({length: 120}, (_, i) => "   --space-" + (i+1) + ": " + (i+1)*2 + "px;")
      const patch = ["--- a/styles.css", "+++ b/styles.css", "@@ -1,121 +1,121 @@",
        "-  --text: 12px;", "+  --text: 14px;", ...tokens, "@@ -130,3 +130,3 @@",
        " .sidebar {", "-  padding: 8px;", "+  padding: var(--space-6);", " }"].join("\\n")
      createRoot(document.getElementById("root")).render(<CodevalancheStudioDiff patch={patch} path="styles.css"/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 960, height: 680 },
  })
  const viewport = page.getByTestId("studio-diff-viewport")
  const reading = () => viewport.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    const first = Array.from(el.querySelectorAll<HTMLElement>("[data-diff-row]"))
      .find(row => row.getBoundingClientRect().top >= bounds.top - 0.5)
    return { top: el.scrollTop, first: first?.textContent, folded: el.querySelectorAll(".cv-diff-fold").length }
  })
  const states = []
  for (const mode of ["unified", "split"]) {
    const active = page.getByRole("button", { name: mode === "unified" ? "Unified" : "Side by side", exact: true })
    if (mode === "split") await active.click()
    assert.equal(await active.getAttribute("aria-pressed"), "true")
    assert.equal(await viewport.getAttribute("data-mode"), mode)
    await viewport.locator(".cv-diff-fold button").click()
    await viewport.locator(".cv-diff-fold").waitFor({ state: "detached" })
    await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
    const before = await reading()
    assert.ok(before.top > 0 && before.first?.includes("--space-"), "the second change must be visible after scrolling")
    assert.match(await viewport.innerText(), /var\(--space-6\)/)
    await active.focus()
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-mode-" + mode + "-1.png"})
    await active.press("Enter")
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-mode-" + mode + "-2.png"})
    const after = await reading()
    states.push({ mode, before, after })
    assert.equal(await active.getAttribute("aria-pressed"), "true")
  }
  await page.getByTestId("diff-changes-only").click()
  assert.equal(await page.getByTestId("diff-changes-only").getAttribute("aria-pressed"), "true")
  assert.ok(await viewport.locator(".cv-diff-fold").count() > 0)
  assert.deepEqual(errors, [])
  assert.deepEqual(states.map(s => s.after), states.map(s => s.before))
})
