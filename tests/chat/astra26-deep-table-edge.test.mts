import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the last Markdown field and its heading stay readable without sideways scrolling or overlap", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { mermaid: 'module.exports = {}' },
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {useState} from "react"
      import {createRoot} from "react-dom/client"
      import {createCodevalancheStudioAssistantMarkdownComponents} from "@/app/studio/_components/codevalancheStudioAssistantMarkdownComponents"
      const md = createCodevalancheStudioAssistantMarkdownComponents({})
      function Page(){
        const [project,setProject] = useState("North")
        const rtl = project==="South"
        const titles = ["Reference","Region","Shipped","Customer","Warehouse","Balance","Approver",rtl?"رسم":"VAT"]
        const values = ["INV-2026-120427","Westmeadows","2026/12/14","Morningstar","Stonybrook","USD7892.50","Alexandru",rtl?"٣":"5%"]
        return <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) 260px"}}>
          <main className="min-w-0 p-4" dir={rtl?"rtl":"ltr"}>
            <article key={project} style={{maxWidth:680,marginInline:"auto"}} className="cv-agent-response cv-response-body">
              <md.p>{rtl?"ملخص الشحنات":"North · Check the tax in the last column."}</md.p>
              <md.table>
                <md.thead><md.tr>{titles.map(label=><md.th key={label}>{label}</md.th>)}</md.tr></md.thead>
                <md.tbody><md.tr>{values.map(value=><md.td key={value}>{value}</md.td>)}</md.tr></md.tbody>
              </md.table>
              <md.p>{rtl?"المبلغ قبل الضريبة":"The balance excludes taxes."}</md.p>
            </article>
          </main>
          <aside className="flex flex-col gap-2 border-s p-4">
            {["North","South"].map(p=><button key={p} type="button" className="rounded border p-2 aria-pressed:font-bold"
              aria-pressed={p===project} onClick={()=>setProject(p)}>{p}</button>)}
          </aside>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Page/>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:1160,height:360},language:"en",theme:"dark",
  })
  await page.emulateMedia({reducedMotion:"reduce"})
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-table-edge-"+n+".png",animations:"disabled"})
  }
  const box = page.locator("main .cv-agent-table")
  const actions = page.locator("main .cv-agent-table-actions")
  const expand = actions.getByRole("button").last()
  const coverage = []
  for(const [index,name] of ["North","South"].entries()){
    if(index){
      await page.setViewportSize({width:654,height:360})
      await page.getByRole("button",{name,exact:true}).press("Enter")
    }
    await expand.press("Tab")
    assert.ok(await box.evaluate(el=>document.activeElement===el && el.scrollWidth<=el.clientWidth && el.scrollLeft===0))
    await shot(index*4+1)
    const last = box.locator("tbody td").last()
    const clear = async () => {
      await last.scrollIntoViewIfNeeded()
      const label = await last.evaluate(cell=>getComputedStyle(cell,"::before").content)
      assert.ok(label.includes(index?"رسم":"VAT"))
      return last.evaluate(cell=>{
        const text = document.createRange()
        text.selectNodeContents(cell)
        const r = text.getBoundingClientRect()
        const x = (r.left+r.right)/2
        const y = (r.top+r.bottom)/2
        return cell.contains(document.elementFromPoint(x,y))
      })
    }
    await shot(index*4+2)
    coverage.push(await clear())
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector("article")!.getBoundingClientRect().width <= 680))
    await page.keyboard.press("Shift+Tab")
    assert.ok(await expand.evaluate(el=>document.activeElement===el))
    await page.keyboard.press("Enter")
    const dialog = page.getByTestId("studio-assistant-table-dialog")
    await dialog.waitFor()
    await shot(index*4+3)
    assert.equal(await dialog.getByRole("columnheader").last().textContent(),index?"رسم":"VAT")
    await page.keyboard.press("Escape")
    await dialog.waitFor({state:"detached"})
    assert.ok(await expand.evaluate(el=>document.activeElement===el))
    await page.keyboard.press("Tab")
    await shot(index*4+4)
    coverage.push(await clear())
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(coverage,[true,true,true,true],"the last heading must be readable before and after the dialog, in LTR and RTL")
})
