import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_AR, CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"

const shots = getEnvironment().ASTRA_SHOTS
for (const rtl of [false, true]) test(`wide response tables adapt to their pane while copying as tables (${rtl ? "RTL" : "LTR"})`, async t => {
  const language = rtl ? "ar" : "en"
  const labels = rtl ? CODEVALANCHE_STUDIO_MESSAGES_AR : CODEVALANCHE_STUDIO_MESSAGES_EN
  // Give the comparison genuinely wide fields, even when words wrap at spaces.
  const headers = rtl ? ["الهاتف","الشاشة","البطارية","الوزن","الطراز","الرقم التسلسلي","الدفعة"]
    : ["Phone","Screen","Battery","Weight","Model","Serial number","Batch"]
  const phones = rtl ? [["الهاتف أ","٦٫١ بوصة","٢٠ ساعة","١٧٠ غ"],["الهاتف ب","٦٫٧ بوصة","٢٦ ساعة","١٩٩ غ"]]
    : [["Phone A","6.1 inches","20 hours","170 g"],["Phone B","6.7 inches","26 hours","199 g"]]
  const rows = phones.map((phone,i) => [...phone, `DEMO2026DUALSIM128GB${i}`, `TEST000000000000000${i}`, `2026122700000000000${i}`])
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { mermaid: 'module.exports = {}' },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub(labels, language) },
    entry: `
      import {createRoot} from "react-dom/client"
      import {createCodevalancheStudioAssistantMarkdownComponents} from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      import {CodevalancheStudioUserMessageText as Message} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      window.ClipboardItem=class{constructor(items){this.items=items}}
      Object.defineProperty(navigator,"clipboard",{value:{write:async ([item])=>{
        window.snapshot=[await item.items["text/plain"].text(),await item.items["text/html"].text()]
      }}})
      const root = createRoot(document.getElementById("root"))
      const headers = ${JSON.stringify(headers)}, rows = ${JSON.stringify(rows)}
      window.draw = extra => root.render(<main className="min-h-screen bg-[var(--cv-bg)] p-4 text-[var(--cv-fg)]">
        <Message>${rtl ? "قارن بين الهاتفين." : "Compare the two phones."}</Message>
        <article className="cv-agent-response cv-response-body mt-4">
          <md.table>
            <md.thead><md.tr>{headers.map((label,i)=><md.th key={i}>{label}</md.th>)}</md.tr></md.thead>
            <md.tbody>{rows.map((row,i)=><md.tr key={i}>{row.map((value,j)=>
              <md.td key={j}>{j===1?<em>{value}</em>:value}</md.td>)}</md.tr>)}
              {extra && <md.tr><md.td>Extra</md.td><md.td><a href="#details">{"part".repeat(45)}</a></md.td>
                <md.td>One<br/>Two</md.td><md.td>3</md.td><md.td/><md.td/><md.td/></md.tr>}
            </md.tbody>
          </md.table>
        </article>
      </main>)
      window.draw(false)
      window.__ready = true
    `,
  }, { language, direction:rtl ? "rtl" : "ltr", viewport:{width:600,height:440} })
  page.setDefaultTimeout(4000)
  const box = page.locator("main .cv-agent-table")
  const table = box.locator("table")
  await table.waitFor()
  const settle = () => page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
  const cards = () => box.locator("tbody").evaluate(el => getComputedStyle(el).display === "grid")
  const fits = () => box.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)
  const layouts = []
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark)
    for (const width of [600, 340]) {
      await page.setViewportSize({width,height:440})
      await settle()
      const compact = await cards()
      const [a,b] = await box.locator("tbody tr").evaluateAll(rows => rows.map(row => row.getBoundingClientRect().top))
      layouts.push({compact, fits:await fits(), pair:a === b})
      if (shots) await page.screenshot({path:shots + "/" + [compact?"after":"before",language,dark?"dark":"light",width].join("-") + ".png", animations:"disabled"})
    }
  }
  assert.deepEqual(layouts, [true,false,true,false].map(pair => ({compact:true, fits:true, pair})))
  assert.equal(await box.locator("td em").count(), 2)
  const fields = box.locator("tbody tr").first().locator("td")
  for (const [index, label] of headers.entries()) {
    if (index) assert.ok((await fields.nth(index).evaluate(el => getComputedStyle(el,"::before").content)).includes(label))
  }
  await page.getByRole("button",{name:labels["studio.message.table.copy"]}).click()
  await page.waitForFunction(() => !!Reflect.get(window, "snapshot"))
  const [plain,html] = await page.evaluate(() => Reflect.get(window, "snapshot"))
  const line = (values:string[]) => "| " + values.join(" | ") + " |"
  assert.equal(plain,[line(headers),line(headers.map(()=>"---")),...rows.map(line)].join("\n"))
  assert.equal(html, "<table><thead><tr><th>"+headers.join("</th><th>")+"</th></tr></thead><tbody>"+
    rows.map(row=>"<tr><td>"+row.join("</td><td>")+"</td></tr>").join("")+"</tbody></table>")
  await page.setViewportSize({width:980,height:540})
  await settle()
  assert.equal(await cards(), false, "plenty of room for the original table")
  await page.locator("article").evaluate(el => el.style.width = "300px")
  await settle()
  assert.equal(await cards(), true, "narrow pane in a wide window")
  await page.evaluate(() => Reflect.get(window,"draw")(true))
  await box.getByText("Extra").waitFor()
  await settle()
  assert.ok(await fits())
  assert.equal(await box.getByRole("link").getAttribute("href"), "#details")
  assert.equal(await box.locator("br").count(), 1)
  assert.deepEqual(errors, [])
})
