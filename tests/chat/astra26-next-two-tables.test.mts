import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("a late rich-copy refusal in the first table leaves the second table's copy and check intact", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import { createRoot } from "react-dom/client"
      import { createCodevalancheStudioAssistantMarkdownComponents } from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      const clip = window.clip = { attempts: 0, writes: [] }
      window.ClipboardItem = class { constructor(items) { this.items = items } }
      Object.defineProperty(navigator, "clipboard", { value: {
        write() {
          if (++clip.attempts === 1) return new Promise((_, reject) => {
            clip.refuse = () => reject(Error("First table HTML refused"))
          })
          return Promise.reject(Error("Second table HTML refused"))
        },
        async writeText(text) {
          clip.writes.push(text)
          document.querySelector("output").textContent = text
        },
      } })
      createRoot(document.getElementById("root")).render(
        <main className="cv-agent-response cv-response-body mx-auto max-w-2xl p-6">
          {["Orders", "Returns"].map(report => <md.table key={report}>
            <md.thead><md.tr><md.th>Report</md.th></md.tr></md.thead>
            <md.tbody><md.tr><md.td>{report}</md.td></md.tr></md.tbody>
          </md.table>)}
          <p>Simulated clipboard</p><output className="whitespace-pre-wrap"></output>
        </main>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: { width: 960, height: 680 }, language: "en", theme: "light",
  })
  const shot = async (step: number) => {
    if (shotsFolder) await page.screenshot({ path: shotsFolder + "/next-two-tables-" + step + ".png" })
  }
  const actions = page.locator(".cv-agent-table-actions")
  const copy = (index: number) => actions.nth(index).getByRole("button").first()
  const state = () => page.evaluate(() => ({
    writes: Reflect.get(window, "clip").writes,
    text: document.querySelector("output")?.textContent,
    checks: Array.from(document.querySelectorAll(".cv-agent-table-actions"), el => el.getAttribute("data-copied")),
  }))
  await copy(0).focus()
  await page.keyboard.press("Enter")
  await shot(1)
  await copy(1).focus()
  await page.keyboard.press("Enter")
  await page.locator('.cv-agent-table-actions[data-copied="true"]').waitFor()
  const before = await state()
  await shot(2)
  await page.evaluate(async () => {
    Reflect.get(window, "clip").refuse()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  const after = await state()
  await shot(3)
  assert.deepEqual(errors, [])
  assert.equal(await page.evaluate(() => Reflect.get(window, "clip").attempts), 2)
  assert.equal(await copy(1).evaluate(button => button === document.activeElement), true)
  const text = "| Report |\n| --- |\n| Returns |"
  assert.deepEqual(before, { writes: [text], text, checks: ["false", "true"] })
  assert.deepEqual(after, before, "the older refusal must neither rewrite the clipboard nor mark Orders as copied")
})
