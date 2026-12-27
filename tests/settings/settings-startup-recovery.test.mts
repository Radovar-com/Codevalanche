import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { loadCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettingsLoader.ts"
import { fetchCodevalancheDesktopSettings } from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO as ro } from "../helpers/localizedTexts.mts"

const healthy = JSON.stringify({ schemaVersion: "1.0.0", providers: [], localization: { uiLocale: "en" } })
const incomplete = '{"schemaVersion":"1.0.0","providers":['
const future = '{"schemaVersion":"2.0.0","providers":[]}'
const native = process.env.CODEVALANCHE_SETTINGS_STARTUP_FIXTURES

test("startup reads a real synthetic file through the loader, localization runtime and Studio notice", async t => {
  const dir = await mkdtemp(join(tmpdir(), "settings-startup-"))
  const inaccessible = join(dir, "unreadable")
  await mkdir(inaccessible)
  const good = join(dir, "available.json")
  await writeFile(good, healthy)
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
    { name: "blocked", input: null, reads: 2, key: "settings.dialog.couldNotLoadDesktopSettings" },
    { name: "future", input: future, reads: 1, key: "settings.localModels.modelSettings.unsupportedSaved" },
    { name: "incomplete", input: incomplete, reads: 2, key: "settings.damagedFile.title" },
    { name: "standalone incomplete", input: incomplete, reads: 2, key: "settings.damagedFile.title" },
    { name: "briefly incomplete", input: incomplete, reads: 2, key: null },
    { name: "briefly blocked", input: null, reads: 2, key: null },
    { name: "healthy", input: healthy, reads: 1, key: null },
  ]) await t.test(scenario.name, async t => {
    const original = scenario.input === null ? inaccessible : join(dir, scenario.name + ".json")
    if (scenario.input !== null) await writeFile(original, scenario.input)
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
      const source = restoredExternally || (scenario.key === null && reads > 1) ? good : original
      const result = await loadCodevalancheDesktopSettings({
        env: { CODEVALANCHE_DESKTOP_SETTINGS_PATH: source }, readText: path => readFile(path, "utf8"),
      })
      if (native) {
        const name = source === good ? "healthy" : scenario.name.replace(/^(briefly|standalone) /u, "")
        const body = await readFile(join(native, name + ".json"), "utf8")
        const response = JSON.parse(body)
        assert.deepEqual([response.loadState, response.error], [result.state, result.error])
        return route.fulfill({ contentType: "application/json", body })
      }
      return route.fulfill({ json: {
        ok: true, loadState: result.state, source: result.source, error: result.error, settings: result.settings,
        writable: result.state === "file", runtimeInventoryPending: false,
        // The engine names a file that is not whole JSON by code; this stand-in answers in its place.
        ...(result.state === "invalid_file" ? { loadError: "settings_json_invalid" } : {}),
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
    if (scenario.input !== null) assert.equal(await readFile(original, "utf8"), scenario.input)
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
