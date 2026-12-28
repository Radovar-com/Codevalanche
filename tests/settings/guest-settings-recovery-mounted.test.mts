import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN as copy } from "../helpers/localizedTexts.mts"

test("Guest settings replace a stale recovery action on refresh, including a refused restore", async t => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioSettingsDialog} from "../../app/studio/_components/CodevalancheStudioSettingsDialog"
      import {CodevalancheDamagedSettingsBanner} from "../../app/studio/_components/CodevalancheDamagedSettingsNotice"
      import {refreshCodevalancheSession} from "../../lib/codevalanche/session/useCodevalancheSession"
      refreshCodevalancheSession().then(() => createRoot(document.querySelector("main")).render(<>
        <CodevalancheDamagedSettingsBanner/>
        <CodevalancheStudioSettingsDialog open initialSection="general" onOpenChange={()=>{}}
          returnFocusRef={{current:null}} workspaces={[]} selectedWorkspace={null} projectId={null} boundProjectId={null}/>
      </>))
    ` },
    bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, platform: "browser", jsx: "automatic", define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  const settings = createDefaultCodevalancheDesktopSettings()
  const damaged = { loadState: "invalid_file", error: "Failed to parse JSON", loadError: "settings_json_invalid" }
  const future = { loadState: "read_failed", error: "settings_schema_unsupported" }
  const saved = { loadState: "file", error: null, source: "file", writable: true, revision: "saved" }
  let state: typeof saved | typeof damaged = damaged
  let posts = 0
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (path.endsWith("/session")) return route.fulfill({ json: { ok: true, session: { tenantId: "fixture", userId: "guest", isGuest: true } } })
    if (path === "/api/codevalanche-desktop/settings") {
      const restore = route.request().method() === "POST"
      const refused = restore && ++posts === 1
      if (restore) state = refused ? future : saved
      return route.fulfill({ status: refused ? 409 : 200, json: {
        settings, ok: !refused, source: "default", writable: false, runtimeInventoryPending: false, ...state,
        ...(refused ? { error: "settings_not_damaged" } : restore ? { backupFileName: "settings.json.corrupt-123-sample" } : {}),
      } })
    }
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const notice = page.getByTestId("codevalanche-damaged-settings-notice")
  const entry = page.getByTestId("codevalanche-settings-recovery-open")
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("codevalanche-desktop-settings-changed")))
  await notice.waitFor().catch(e => { assert.deepEqual(errors, []); throw e })
  assert.equal(await entry.count(), 1)
  state = { loadState: "read_failed", error: "settings_file_read_failed" }
  await refresh()
  await notice.waitFor({ state: "detached" })
  assert.equal(await entry.count(), 0)
  await page.getByText(copy["settings.dialog.couldNotLoadDesktopSettings"], { exact: false }).first().waitFor()
  assert.equal(posts, 0)
  state = damaged
  await refresh()
  await notice.getByRole("button").click()
  await notice.waitFor({ state: "detached" })
  assert.equal(posts, 1)
  await page.getByText(copy["settings.localModels.modelSettings.unsupportedSaved"], { exact: true }).first().waitFor()
  assert.equal(await page.getByTestId("codevalanche-damaged-settings-restored").count(), 0)
  assert.doesNotMatch(await page.locator("body").innerText(), /settings_schema_unsupported|read_failed|settings_not_damaged/u)
  state = damaged
  await refresh()
  await notice.getByRole("button").click()
  const success = page.getByTestId("codevalanche-damaged-settings-restored")
  await success.waitFor()
  assert.match(await success.innerText(), /settings\.json\.corrupt-123-sample/u)
  assert.equal(posts, 2)
  state = damaged
  await refresh()
  await notice.waitFor()
  assert.equal(await success.count(), 0)
  assert.equal(await entry.count(), 1)
  assert.deepEqual(errors, [])
})
