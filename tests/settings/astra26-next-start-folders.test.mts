import assert from "node:assert/strict"
import test from "node:test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("New project keeps both folder endings readable and each action tied to its path when the primary changes", async t => {
  const parent = String.raw`E:\Demo\CustomerServices\Orders\HistoricalReports\ReleaseCandidate\InternalReview` + "\\"
  const west = parent + "Settlement_WEST"
  const east = parent + "Settlement_EAST"
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import { createElement } from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioNewHubDialog } from "@/app/studio/_components/CodevalancheStudioNewHubDialog"
      globalThis.picks = ${JSON.stringify([west, east])}
      globalThis.effects = []
      globalThis.fetch = async () => { globalThis.effects.push("fetch"); return new Response(null, {status: 405}) }
      createRoot(document.getElementById("root")).render(createElement(CodevalancheStudioNewHubDialog, {
        variant: "project", open: true, onOpenChange() {}, subject: { tenantId: "t", userId: "u" },
        openCoordinator: async () => { globalThis.effects.push("coordinator"); return "unused" },
        onCreated() { globalThis.effects.push("created") },
      }))
      globalThis.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({refresh(){}});" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
      "lib/desktop/codevalancheDesktopModeClient": `
        exports.pickCodevalancheDesktopWorkspaceFolderFromGlobal = async () => ({ok:true, path:globalThis.picks.shift()})
        exports.pickCodevalancheDesktopGithubImportFolderFromGlobal = async () => ({canceled:true})`,
    },
  }), { origin: "https://codevalanche-component.test", language: "en", initialCss: await onboardingBrowserCss(), viewport: {width: 960, height: 900} })
  page.setDefaultTimeout(5000)
  const shot = async (n: number) => {
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/next-start-folders-" + n + ".png", animations: "disabled"})
  }
  const rows = page.getByTestId("new-project-folder")
  const makePrimary = page.getByTestId("new-project-make-primary")
  const findings: string[] = []
  async function inspect(paths: string[], n: number) {
    await rows.last().scrollIntoViewIfNeeded()
    assert.equal(await rows.count(), paths.length)
    assert.equal(await rows.first().getByTestId("new-project-primary").textContent(), EN["studio.hub.project.primary"])
    for (const [index, path] of paths.entries()) {
      const row = rows.nth(index)
      assert.equal(await row.getAttribute("title"), path)
      const metrics = await row.getByText(path, {exact: true}).evaluate(label => {
        const card = label.closest<HTMLElement>('[data-testid="new-project-folder"]')!
        const text = label.firstChild!
        const suffix = document.createRange()
        suffix.setStart(text, text.textContent!.length - 4)
        suffix.setEnd(text, text.textContent!.length)
        const box = label.getBoundingClientRect()
        const bounds = card.getBoundingClientRect()
        const visible = Array.from(suffix.getClientRects()).every(rect => rect.width > 0 && rect.left >= box.left - 1
          && rect.right <= box.right + 1 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1)
        const controls = Array.from(card.querySelectorAll("button"))
        return {
          visible: visible && suffix.getBoundingClientRect().width > 0 && label.scrollWidth <= label.clientWidth + 1,
          contained: bounds.left >= -1 && bounds.right <= innerWidth + 1 && card.scrollWidth <= card.clientWidth + 1,
          labels: controls.map(button => document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent ?? null),
        }
      })
      if (!metrics.visible || !metrics.contained || metrics.labels.length !== (index ? 2 : 1)
        || metrics.labels.some(value => value !== path)) findings.push(JSON.stringify({n, index, path, ...metrics}))
    }
    const footer = await page.getByTestId("new-hub-dialog").evaluate(el=>{
      const rect=el.getBoundingClientRect()
      const buttons=[...el.querySelectorAll("form button")].filter(button=>button.textContent==="Cancel"||button.getAttribute("data-testid")==="new-hub-create")
      return buttons.length===2&&buttons.every(button=>{
        const b=button.getBoundingClientRect()
        return b.y>=rect.y&&b.bottom<=rect.bottom&&b.bottom<=innerHeight&&button.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))
      })
    })
    if (!footer) findings.push("footer outside dialog at "+n)
    await shot(n)
  }
  await page.getByTestId("new-hub-context-empty").click()
  await rows.first().waitFor()
  await page.getByTestId("new-project-add-folder").click()
  await page.getByTestId("new-hub-context-folder").click()
  await makePrimary.waitFor()
  assert.equal(await makePrimary.textContent(), EN["studio.hub.project.makePrimary"])
  await inspect([west, east], 1)
  await page.setViewportSize({width: 390, height: 900})
  await makePrimary.focus()
  await inspect([west, east], 2)
  await page.keyboard.press("Enter")
  await rows.first().getByText(east, {exact: true}).waitFor()
  const removeWest = rows.nth(1).getByRole("button", {name: EN["studio.core.removeReference"] as string, exact: true})
  await removeWest.focus()
  await inspect([east, west], 3)
  await page.setViewportSize({width:960,height:680})
  await removeWest.focus()
  await inspect([east,west],5)
  await page.keyboard.press("Enter")
  await rows.nth(1).waitFor({state: "detached"})
  await page.setViewportSize({width:390,height:900})
  await inspect([east], 4)
  await page.getByTestId("new-hub-goal").focus()
  await page.keyboard.press("Tab")
  assert.equal(await page.evaluate(()=>document.activeElement?.textContent),"Cancel")
  await page.keyboard.press("Tab")
  assert.equal(await page.getByTestId("new-hub-create").evaluate(el=>el===document.activeElement),true)
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "effects")), [])
  assert.deepEqual(errors, [])
  assert.deepEqual(findings, [], "Both endings must fit each folder row and describe its own controls after a reorder")
})
