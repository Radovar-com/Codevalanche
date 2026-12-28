import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { fetchCodevalancheDesktopSettings } from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO as ro } from "../helpers/localizedTexts.mts"

const defaults = createDefaultCodevalancheDesktopSettings()
/** The engine's answers (desktop/domains/settings/tests/startup_read.rs captures the real ones). */
const blocked = { name: "blocked", loadState: "read_failed", error: "settings_file_read_failed", settings: defaults }
const future = { name: "future", loadState: "read_failed", error: "settings_schema_unsupported", settings: defaults }
const incomplete = { name: "incomplete", loadState: "invalid_file", error: "Failed to parse JSON", settings: defaults, loadError: "settings_json_invalid" }
const healthy = { name: "healthy", loadState: "file", error: null, settings: { ...defaults, localization: { ...defaults.localization!, uiLocale: "en" as const } } }
const native = process.env.CODEVALANCHE_SETTINGS_STARTUP_FIXTURES

test("startup takes the settings answer through the localization runtime and Studio notice", async t => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import {createRoot} from "react-dom/client"
      import {useCodevalancheLocalization} from "../../lib/localization/codevalancheLocalizationRuntime"
      import {CodevalancheDamagedSettingsBanner} from "../../app/studio/_components/CodevalancheDamagedSettingsNotice"
      function Startup() {
        const {loaded, writable} = useCodevalancheLocalization()
        return <><output data-ready={loaded && writable}/><CodevalancheDamagedSettingsBanner standalone={location.search === "?standalone"}/></>
      }
      createRoot(document.querySelector("main")).render(<Startup/>)
    ` },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  for (const scenario of [
    { name: "blocked", input: blocked, reads: 2, key: "settings.dialog.couldNotLoadDesktopSettings" },
    { name: "future", input: future, reads: 1, key: "settings.localModels.modelSettings.unsupportedSaved" },
    { name: "incomplete", input: incomplete, reads: 2, key: "settings.damagedFile.title" },
    { name: "standalone incomplete", input: incomplete, reads: 2, key: "settings.damagedFile.title" },
    { name: "briefly incomplete", input: incomplete, reads: 2, key: null },
    { name: "briefly blocked", input: blocked, reads: 2, key: null },
    { name: "healthy", input: healthy, reads: 1, key: null },
  ]) await t.test(scenario.name, async t => {
    const page = await browser.newPage({ locale: "ro-RO" })
    t.after(() => page.close())
    page.setDefaultTimeout(4000)
    const writes: string[] = []
    const errors: string[] = []
    let restoredExternally = false
    let reads = 0
    page.on("pageerror", error => errors.push(error.message))
    await page.route("**/*", async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      if (request.method() !== "GET") writes.push(request.method())
      if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
      if (path !== "/api/codevalanche-desktop/settings") return route.fulfill({ status: 404 })
      reads++
      const { name, ...result } = restoredExternally || (scenario.key === null && reads > 1) ? healthy : scenario.input
      if (native) {
        const body = await readFile(join(native, name + ".json"), "utf8")
        const response = JSON.parse(body)
        assert.deepEqual([response.loadState, response.error], [result.loadState, result.error])
        return route.fulfill({ contentType: "application/json", body })
      }
      return route.fulfill({ json: {
        ok: true, source: result.loadState === "file" ? "file" : "default", ...result,
        writable: result.loadState === "file", runtimeInventoryPending: false,
      } })
    })
    const standalone = scenario.name.startsWith("standalone")
    await page.goto("http://fixture.invalid/studio" + (standalone ? "?standalone" : ""))
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const notice = page.getByTestId(standalone ? "codevalanche-damaged-settings-notice" : "codevalanche-settings-startup-notice")
    if (scenario.key) {
      await page.locator('html[lang="ro"]').waitFor()
      assert.equal(reads, scenario.reads)
      assert.ok((await page.locator("main").innerText()).includes(String(ro[scenario.key])), scenario.name)
      assert.equal(await page.getByTestId("codevalanche-settings-recovery-open").count(), scenario.input === incomplete && !standalone ? 1 : 0)
      assert.equal(await notice.getByRole("button", { name: String(ro["common.retry"]) }).count(), 1)
      assert.doesNotMatch(await page.locator("main").innerText(), /settings_|schemaVersion|Failed to parse|\.json/u)
      restoredExternally = true
      await notice.getByRole("button", { name: String(ro["common.retry"]) }).click()
    }
    await page.locator('output[data-ready="true"]').waitFor({ state: "attached" })
    assert.equal(await page.locator("html").getAttribute("lang"), "en")
    assert.equal(await notice.count(), 0)
    if (!scenario.key) assert.equal(reads, scenario.reads)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
  })
})

test("cancelling while a partial file settles prevents the second GET", async () => {
  const controller = new AbortController()
  let reads = 0
  const result = await fetchCodevalancheDesktopSettings(async () => {
    reads++
    setTimeout(() => controller.abort(), 5)
    return Response.json({ settings: createDefaultCodevalancheDesktopSettings(), ok: true,
      loadState: "invalid_file", error: "Failed to parse JSON", loadError: "settings_json_invalid" })
  }, { signal: controller.signal })
  assert.equal(result.error, "settings_request_cancelled")
  assert.equal(reads, 1)
})
