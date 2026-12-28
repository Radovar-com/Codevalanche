import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN as copy } from "../helpers/localizedTexts.mts"

test("Enter in the Settings search opens the first page it found", async t => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioSettingsDialog} from "../../app/studio/_components/CodevalancheStudioSettingsDialog"
      import {refreshCodevalancheSession} from "../../lib/codevalanche/session/useCodevalancheSession"
      refreshCodevalancheSession().then(() => createRoot(document.querySelector("main")).render(
        <CodevalancheStudioSettingsDialog open initialSection="general" onOpenChange={()=>{}}
          returnFocusRef={{current:null}} workspaces={[]} selectedWorkspace={null} projectId={null} boundProjectId={null}/>))
    ` },
    bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, platform: "browser", jsx: "automatic", define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(10_000)
  const settings = createDefaultCodevalancheDesktopSettings()
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (path.endsWith("/session")) return route.fulfill({ json: { ok: true, session: { tenantId: "fixture", userId: "guest", isGuest: true } } })
    if (path === "/api/codevalanche-desktop/settings") return route.fulfill({ json: { settings, ok: true, source: "file", writable: true, runtimeInventoryPending: false, loadState: "file", error: null, revision: "saved" } })
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const search = page.getByLabel(copy["settings.common.searchSettings"])
  const current = page.locator('nav [aria-current="page"]')
  await search.fill("zzzqq")
  await search.press("Enter")
  assert.equal(await search.inputValue(), "zzzqq", "nothing found: Enter leaves the search as it is")
  assert.equal((await current.innerText()).trim(), "General")
  await search.fill("zoom")
  await search.press("Enter")
  await current.filter({ hasText: "Appearance" }).waitFor()
  assert.equal((await current.innerText()).trim(), "Appearance")
  assert.equal(await search.inputValue(), "")
})
