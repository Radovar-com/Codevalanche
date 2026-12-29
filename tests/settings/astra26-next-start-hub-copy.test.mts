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

test("New project explains what opens when the Coordinator is off and never asks to enable it when already on", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import { createElement } from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioNewHubDialog } from "@/app/studio/_components/CodevalancheStudioNewHubDialog"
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
        exports.pickCodevalancheDesktopWorkspaceFolderFromGlobal = async () => ({canceled:true})
        exports.pickCodevalancheDesktopGithubImportFolderFromGlobal = async () => ({canceled:true})`,
    },
  }), { origin: "https://codevalanche-component.test", language: "en", initialCss: await onboardingBrowserCss(), viewport: {width: 960, height: 900} })
  page.setDefaultTimeout(5000)
  const shot = async (n: number) => {
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/next-start-hub-copy-" + n + ".png", animations: "disabled"})
  }
  const toggle = page.getByTestId("new-project-coordinator-switch")
  const goal = page.getByTestId("new-hub-goal")
  const panel = page.getByTestId("new-project-coordinator")
  await toggle.waitFor()
  await page.getByText(EN["studio.newProject.what"] as string, {exact: true}).waitFor()
  await panel.getByText(EN["studio.hub.project.coordinatorDescription"] as string, {exact: true}).waitFor()
  assert.equal(await toggle.getAttribute("aria-checked"), "true")
  assert.equal(await goal.inputValue(), "")
  const start = await page.getByTestId("new-hub-dialog").innerText()
  await shot(1)
  await toggle.focus()
  await page.keyboard.press("Space")
  await goal.waitFor({state: "detached"})
  await panel.getByText(EN["studio.hub.project.coordinatorOff"] as string, {exact: true}).waitFor()
  assert.equal(await toggle.getAttribute("aria-checked"), "false")
  const off = await panel.innerText()
  await shot(2)
  await page.keyboard.press("Space")
  await goal.waitFor()
  assert.equal(await toggle.getAttribute("aria-checked"), "true")
  await shot(3)
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "effects")), [])
  assert.deepEqual(errors, [])
  assert.doesNotMatch(start, /turn on the coordinator/i)
  assert.match(off, /one agent that leads the others/i)
  assert.match(off, /add it later/i)
})
