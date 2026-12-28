import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("table copy shows a refusal, ignores an older success and recovers on plain-text retry", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    },
    entry: `
      import { createRoot } from "react-dom/client"
      import { createCodevalancheStudioAssistantMarkdownComponents } from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      window.ClipboardItem = class { constructor(items) { this.items = items } }
      window.rich = 0
      window.plain = []
      Object.defineProperty(navigator, "clipboard", {value: {
        write() {
          if (++window.rich === 1) return new Promise(resolve => { window.confirmFirst = resolve })
          return Promise.reject(new Error("HTML unavailable"))
        },
        async writeText(markdown) {
          window.plain.push(markdown)
          if (window.plain.length === 1) throw new Error("Write refused")
        },
      }})
      createRoot(document.getElementById("root")).render(
        <main className="cv-agent-response cv-response-body mx-auto max-w-2xl p-6">
          <md.table>
            <md.thead><md.tr><md.th>Report</md.th><md.th>Owner</md.th><md.th>Status</md.th></md.tr></md.thead>
            <md.tbody><md.tr><md.td>Monthly totals</md.td><md.td>Alina</md.td><md.td>Ready</md.td></md.tr>
              <md.tr><md.td>Order history</md.td><md.td>Daniel</md.td><md.td>In review</md.td></md.tr></md.tbody>
          </md.table>
        </main>)
      window.__ready = true
    `,
  }), { viewport: { width: 960, height: 680 }, initialCss: await onboardingBrowserCss(), language: "en", theme: "light" })
  const actions = page.locator(".cv-agent-table-actions")
  const copy = actions.getByRole("button").first()
  await copy.press("Enter")
  assert.equal(await page.evaluate(() => (window as any).rich), 1)
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/table-1.png" })
  await copy.press("Enter")
  await page.waitForFunction(() => (window as any).plain.length === 1)
  await page.evaluate(async () => {
    ;(window as any).confirmFirst()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  const status = page.locator(".cv-agent-table-frame").getByRole("status")
  const refusal = { visible: await status.isVisible(), copied: await actions.getAttribute("data-copied") }
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/table-2.png" })
  await copy.press("Space")
  await page.waitForFunction(() => (window as any).plain.length === 2)
  await page.locator('.cv-agent-table-actions[data-copied="true"]').waitFor()
  if (shotsFolder) await page.screenshot({ path: shotsFolder + "/table-3.png" })
  const writes: string[] = await page.evaluate(() => (window as any).plain)
  assert.equal(writes[1], writes[0])
  assert.match(writes[1]!, /Order history \| Daniel \| In review/u)
  assert.equal(await status.count(), 0)
  assert.equal(await copy.evaluate(button => button === document.activeElement), true)
  assert.deepEqual(errors, [])
  assert.deepEqual(refusal, { visible: true, copied: "false" }, "the most recent table copy failed")
})
