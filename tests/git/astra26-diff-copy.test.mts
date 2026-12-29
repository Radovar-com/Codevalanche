import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a late clipboard result never reports success or failure for another diff or a newer copy", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioDiff } from "@/app/studio/_components/CodevalancheStudioDiff"
      const root = createRoot(document.getElementById("root"))
      const writes = []
      Object.defineProperty(navigator, "clipboard", {value: {
        writeText: text => new Promise((resolve, reject) => writes.push({text, resolve, reject}))
      }})
      window.finishCopy = (index, ok) => {
        const write = writes[index]
        if (ok) write.resolve()
        else write.reject(new Error("Clipboard unavailable"))
        return write.text
      }
      window.showDiff = (folder, truncated = false) => {
        const path = folder + "/theme.css"
        const patch = ["--- a/" + path, "+++ b/" + path, "@@ -1,3 +1,3 @@", " .title {",
          "-  font-weight: 400;", "+  font-weight: " + (folder === "editor" ? 600 : 700) + ";", " }"].join("\\n")
        root.render(<CodevalancheStudioDiff path={path} patch={patch} truncated={truncated}/>)
      }
      window.showDiff("editor")
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: { width: 820, height: 330 }, language: "en", theme: "light",
  })
  type Fixture = typeof window & { showDiff(folder: string, truncated: boolean): void; finishCopy(index: number, ok: boolean): string }
  const button = page.getByRole("button", { name: "Copy exact diff", exact: true })
  const status = page.locator('.cv-diff-toolbar [role="status"]')
  const show = async (folder: string, truncated = false) => {
    await page.evaluate(args => (window as Fixture).showDiff(args.folder, args.truncated), { folder, truncated })
    await page.getByTestId("studio-diff-viewport").getByText("+++ b/" + folder + "/theme.css", { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('.cv-diff-toolbar [role="status"]')?.textContent === "")
  }
  async function finish(index: number, ok: boolean) {
    return page.evaluate(async args => {
      const text = (window as Fixture).finishCopy(args.index, args.ok)
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      return text
    }, { index, ok })
  }
  await button.click()
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-copy-1.png"})
  await show("sidebar")
  assert.match(await finish(0, true), /editor\/theme\.css/)
  const lateSuccess = await status.innerText()
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-copy-2.png"})
  await button.click()
  assert.match(await finish(1, true), /sidebar\/theme\.css/)
  assert.equal(await status.innerText(), "Copied")
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/diff-copy-3.png"})

  await show("editor")
  await button.click()
  await show("sidebar")
  await show("editor")
  await finish(2, false)
  const lateFailure = await status.innerText()
  await button.click()
  await button.click()
  await finish(4, false)
  const currentFailure = await status.innerText()
  await finish(3, true)
  const superseded = await status.innerText()
  await show("sidebar", true)
  assert.ok(await button.isDisabled())
  assert.deepEqual(errors, [])
  assert.equal(currentFailure, "The clipboard did not accept the copy.")
  assert.deepEqual({ lateSuccess, lateFailure, superseded }, { lateSuccess: "", lateFailure: "", superseded: currentFailure })
})
