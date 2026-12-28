import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a late copy confirmation belongs to the code that was copied, even as the answer grows", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/desktop/codevalancheDesktopNotificationsClient": "exports.notifyCodevalancheDesktopEvent=()=>{}",
      "app/studio/_components/runningWorkCompletions": "module.exports={}",
      "app/studio/_components/chatMessageMarkdown": "module.exports={}",
    },
    entry: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAssistantCodeFrame as Frame } from "@/app/studio/_components/CodevalancheStudioAssistantCodeFrame"
      const root = createRoot(document.getElementById("root"))
      const partial = "const totals = orders.map(order => order.total)\\n"
      const complete = partial + "const sum = totals.reduce((a, b) => a + b, 0)"
      window.writes = []
      Object.defineProperty(navigator, "clipboard", {value: {writeText(text) {
        window.writes.push(text)
        if (window.writes.length === 1) return new Promise(resolve => { window.confirmFirst = resolve })
        return Promise.resolve()
      }}})
      function show(text) {
        root.render(<main className="cv-agent-response cv-response-body mx-auto max-w-2xl p-6">
          <Frame language="ts" copyText={text} lineCount={text.trimEnd().split("\\n").length}>
            <code className="cv-agent-code" tabIndex={0}>{text}</code>
          </Frame>
        </main>)
      }
      window.finishAnswer = () => show(complete)
      show(partial)
      window.__ready = true
    `,
  }), { viewport: { width: 960, height: 680 }, initialCss: await onboardingBrowserCss(), language: "en", theme: "light" })
  const copy = page.locator(".cv-agent-code-copy")
  await page.locator(".cv-agent-code-wrap").click()
  await copy.click()
  const partial = await page.locator("code").innerText()
  assert.equal(await page.evaluate(() => (window as any).writes.length), 1)
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/code-1.png" })
  await page.evaluate(() => (window as any).finishAnswer())
  await page.locator("code").filter({ hasText: "const sum" }).waitFor()
  await page.evaluate(async () => {
    ;(window as any).confirmFirst()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  const stale = await copy.getAttribute("data-copied")
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/code-2.png" })
  await copy.press("Enter")
  await page.locator('.cv-agent-code-copy[data-copied="true"]').waitFor()
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/code-3.png" })
  const writes: string[] = await page.evaluate(() => (window as any).writes)
  assert.equal(writes.length, 2)
  assert.equal(writes[0]!.trimEnd(), partial.trimEnd())
  assert.equal(writes[1], await page.locator("code").textContent())
  assert.equal(await page.locator(".cv-agent-code-wrap").getAttribute("aria-pressed"), "true")
  assert.deepEqual(errors, [])
  assert.equal(stale, "false", "the completed code was never copied by the first click")
})
