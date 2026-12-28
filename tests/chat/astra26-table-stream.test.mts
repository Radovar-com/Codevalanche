import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a late rich-copy refusal cannot overwrite the complete assistant table with its earlier rows", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import {createRoot} from "react-dom/client"
      import {createCodevalancheStudioAssistantMarkdownComponents} from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      const root = createRoot(document.getElementById("root"))
      const clip = window.clip = {attempts:0, writes:[]}
      window.ClipboardItem = class { constructor(items) { this.items = items } }
      Object.defineProperty(navigator, "clipboard", {value: {
        write() {
          if (++clip.attempts === 1) return new Promise((_,reject) => { clip.refuse = () => reject(Error("HTML refused")) })
          return Promise.reject(Error("HTML refused"))
        },
        async writeText(text) {
          clip.writes.push(text)
          document.querySelector("output").textContent = text
        },
      }})
      function show(complete) {
        root.render(<main className="cv-agent-response cv-response-body mx-auto max-w-2xl p-6">
          <md.table>
            <md.thead><md.tr><md.th>Report</md.th><md.th>Owner</md.th></md.tr></md.thead>
            <md.tbody><md.tr><md.td>Monthly totals</md.td><md.td>Alina</md.td></md.tr>
            {complete && <md.tr><md.td>Order history</md.td><md.td>Daniel</md.td></md.tr>}</md.tbody>
          </md.table>
          <p>Simulated clipboard</p><output className="whitespace-pre-wrap"></output>
        </main>)
      }
      clip.finish = () => show(true)
      show(false)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:960,height:680}, language:"en", theme:"light",
  })
  const shot = async (step:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/table-stream-" + step + ".png"})
  }
  const actions = page.locator(".cv-agent-table-actions")
  const copy = actions.getByRole("button").first()
  await copy.press("Enter")
  await shot(1)
  await page.evaluate(() => Reflect.get(window,"clip").finish())
  await page.getByText("Order history", {exact:true}).waitFor()
  await copy.press("Enter")
  await page.locator('.cv-agent-table-actions[data-copied="true"]').waitFor()
  const complete = await page.locator("output").innerText()
  assert.match(complete,/Order history \| Daniel/)
  await shot(2)
  await page.evaluate(async () => {
    Reflect.get(window,"clip").refuse()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await shot(3)
  assert.deepEqual(errors, [])
  assert.equal(await page.evaluate(() => Reflect.get(window,"clip").attempts), 2)
  assert.deepEqual(await page.evaluate(() => Reflect.get(window,"clip").writes), [complete],
    "no stale plain-text fallback after a newer copy")
  assert.equal(await page.locator("output").innerText(), complete)
  assert.equal(await copy.evaluate(el => el === document.activeElement), true)
})
