import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the assistant table confirms only the rows copied, even as the same answer changes", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantTable as Table} from "@/app/studio/_components/CodevalancheStudioAssistantTable"
      const root = createRoot(document.getElementById("root"))
      const clip = window.clip = {writes:[]}
      Object.defineProperty(navigator, "clipboard", {value: {
        writeText(text) {
          clip.writes.push(text)
          return new Promise(resolve => { clip.accept = resolve })
        },
      }})
      clip.render = (owner, note) => root.render(
        <main className="cv-agent-response cv-response-body mx-auto max-w-2xl p-6">
          <Table>
            <thead><tr><th>Report</th><th>Owner</th></tr></thead>
            <tbody><tr><td>Monthly totals</td><td>Alina</td></tr>
              {owner && <tr><td>Order history</td><td>{owner}</td></tr>}</tbody>
          </Table>
          <p>{note}</p>
        </main>)
      clip.render("", "First report")
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:960,height:680}, language:"en", theme:"light",
  })
  const shot = async (step:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/table-check-" + step + ".png"})
  }
  const actions = page.locator(".cv-agent-table-actions")
  const copy = actions.getByRole("button").first()
  const render = async (owner:string, note:string) => {
    await page.evaluate(({owner,note}) => Reflect.get(window,"clip").render(owner,note), {owner,note})
    await page.getByText(note,{exact:true}).waitFor()
  }
  const accept = () => page.evaluate(async () => {
    Reflect.get(window,"clip").accept()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await copy.press("Enter")
  await shot(1)
  await render("Daniel", "Both reports")
  await accept()
  const stale = await actions.getAttribute("data-copied")
  await shot(2)
  await copy.press("Enter")
  await render("Daniel", "Both reports, ordered by month")
  await accept()
  const same = await actions.getAttribute("data-copied")
  await shot(3)
  await render("Dana", "Owner corrected")
  const edited = await actions.getAttribute("data-copied")
  await shot(4)
  const writes:string[] = await page.evaluate(() => Reflect.get(window,"clip").writes)
  assert.equal(writes.length, 2)
  assert.doesNotMatch(writes[0]!, /Order history/)
  assert.match(writes[1]!, /Order history \| Daniel/)
  assert.equal(await copy.evaluate(el => el === document.activeElement), true)
  assert.deepEqual(errors, [])
  assert.deepEqual({stale,same,edited}, {stale:"false",same:"true",edited:"false"},
    "a check mark must belong to the copied rows, not later additions or corrections")
})
