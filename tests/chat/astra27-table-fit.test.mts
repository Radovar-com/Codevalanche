import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("five columns stay comparable while their words fit and Expand always shows the whole grid", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { mermaid: "module.exports = {}" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import {createRoot} from "react-dom/client"
      import {createCodevalancheStudioAssistantMarkdownComponents} from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      import {CodevalancheStudioAssistantMessageSurface as Answer} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      const root = createRoot(document.getElementById("root"))
      const days = ["Mon", "Tue", "Wed", "Thu", "Fri"]
      const amounts = Array.from({length:8}, (_,i) => days.map((_,j) => (12345.67 + i*200 + j*19).toFixed(2)))
      const reports = [
        ["Total sales by weekday", amounts],
        ["Deliveries by weekday", amounts.map((_,i) => days.map((_,j) => String((i+j)%10)))],
        ["Departments by weekday", [
          ["Internationalization", "Telecommunications", "Electromechanics", "Microelectronics", "Biopharmaceuticals"],
          ["Finance", "Research", "Design", "Engineering", "Sales"]
        ]]
      ]
      window.draw = index => {
        const [title, rows] = reports[index]
        root.render(<main className="min-h-screen bg-[var(--cv-bg)] p-4 text-[var(--cv-fg)]">
          <article data-report={index} style={{marginInline:"auto", overflowWrap:"anywhere"}}>
            <Answer>
              <md.p>{title}</md.p>
              <md.table>
                <md.thead><md.tr>{days.map(day => <md.th key={day}>{day}</md.th>)}</md.tr></md.thead>
                <md.tbody>{rows.map((row,i) =>
                  <md.tr key={i}>{row.map((value,j) => <md.td key={j}>{value}</md.td>)}</md.tr>)}</md.tbody>
              </md.table>
            </Answer>
          </article>
        </main>)
      }
      window.draw(0)
      window.__ready = true
    `,
  }, {
    baselineSha: "a09d9ebb5edfcf12a1530c28058287ee371a84f3",
    baselineFiles: ["app/studio/_components/CodevalancheStudioAssistantTable.tsx"],
    language: "en", theme: "light", viewport: { width: 820, height: 520 },
  })
  await page.emulateMedia({ reducedMotion: "reduce" })
  const box = page.locator("article .cv-agent-table")
  const settle = () => page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  const shot = async (name: string, fullPage = true) => {
    if (getEnvironment().ASTRA_SHOTS) await page.screenshot({
      path: getEnvironment().ASTRA_SHOTS + "/table-fit-" + name + ".png", fullPage, animations: "disabled",
    })
  }
  const draw = async (index: number) => {
    await page.evaluate(index => Reflect.get(window, "draw")(index), index)
    await page.locator('article[data-report="' + index + '"]').waitFor()
  }
  const layout = async (width: number, name?: string) => {
    await page.locator("article").evaluate((article, width) => { article.style.width = width + "px" }, width)
    await settle()
    if (name) await shot(name)
    return box.evaluate(el => {
      const table = el.querySelector("table")!
      return {
        width: el.getBoundingClientRect().width,
        display: getComputedStyle(table.tBodies[0]!).display,
        rows: table.tBodies[0]!.rows.length,
        fits: table.scrollWidth <= el.clientWidth && el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      }
    })
  }
  const numbers = []
  for (const width of [600, 680, 720, 760]) numbers.push(await layout(width, width === 680 ? "numbers-680" : undefined))
  await page.setViewportSize({ width: 380, height: 520 })
  const narrow = await layout(340, "numbers-340")
  const expand = page.locator(".cv-agent-table-actions button").last()
  await expand.press("Enter")
  const dialog = page.getByTestId("studio-assistant-table-dialog")
  await dialog.waitFor()
  await settle()
  await shot("expand-340", false)
  const expanded = await dialog.locator(".cv-agent-table").evaluate(el => {
    const table = el.querySelector("table")!
    el.scrollLeft = el.scrollWidth
    return {
      display: getComputedStyle(table).display, columns: table.tHead!.rows[0]!.cells.length,
      rows: table.tBodies[0]!.rows.length, scrolled: el.scrollLeft > 0,
      lastVisible: table.rows[1]!.cells[4]!.getBoundingClientRect().right <= el.getBoundingClientRect().right,
    }
  })
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "detached" })
  assert.ok(await expand.evaluate(el => document.activeElement === el))
  await draw(1)
  const digits = await layout(340)
  await page.setViewportSize({ width: 820, height: 520 })
  await draw(0)
  const restored = await layout(600)
  await draw(2)
  const words = await layout(600, "words-600")
  await draw(0)
  const updated = await layout(600)
  const grid = (width: number) => ({ width, display: "table-row-group", rows: 8, fits: true })
  const observed = { numbers, narrow, expanded, digits, restored, words, updated }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(errors, [])
  assert.deepEqual(observed, {
    numbers: [600, 680, 720, 760].map(grid),
    narrow: { width: 340, display: "grid", rows: 8, fits: true },
    expanded: { display: "table", columns: 5, rows: 8, scrolled: true, lastVisible: true },
    digits: grid(340), restored: grid(600),
    words: { width: 600, display: "grid", rows: 2, fits: true },
    updated: grid(600),
  })
})
