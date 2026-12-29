import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN as copy } from "../helpers/localizedTexts.mts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"

/**
 * The full Settings window over a settings engine that saves, then fails. A failed write or read answers 500
 * `{ok:false,error}` with no document: desktop/domains/api/src/bindings.rs:145, desktop/src-tauri/src/native_route_fn7.rs:250.
 */
async function openSettings(t: test.TestContext, section: string, browser: { showFullUrl?: boolean } = {}) {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioSettingsDialog} from "../../app/studio/_components/CodevalancheStudioSettingsDialog"
      import {refreshCodevalancheSession} from "../../lib/codevalanche/session/useCodevalancheSession"
      import {useState} from "react"
      function Host() {
        const [open, setOpen] = useState(true)
        return <CodevalancheStudioSettingsDialog open={open} initialSection="${section}" onOpenChange={setOpen}
          returnFocusRef={{current:null}} workspaces={[]} selectedWorkspace={null} projectId={null} boundProjectId={null}/>
      }
      refreshCodevalancheSession().then(() => createRoot(document.querySelector("main")).render(<Host/>))
    ` },
    bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, platform: "browser", jsx: "automatic", define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const chrome = await chromium.launch({ headless: true })
  t.after(() => chrome.close())
  const page = await chrome.newPage({ locale: "en-US" })
  page.setDefaultTimeout(8000)
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  const defaults = createDefaultCodevalancheDesktopSettings()
  const engine = {
    failing: false, version: 1, writes: 0, failures: 0,
    settings: { ...defaults, browser: { ...defaults.browser!, ...browser, siteOverrides: [{ origin: "https://bad.example", openWebsites: "block" as const, downloads: "inherit" as const }] } },
  }
  await page.route("**/*", route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (path.endsWith("/session")) return route.fulfill({ json: { ok: true, session: { tenantId: "fixture", userId: "guest", isGuest: true } } })
    if (path === "/api/codevalanche-desktop/settings") {
      if (engine.failing) { engine.failures++; return route.fulfill({ status: 500, json: { ok: false, error: "settings_io_failed" } }) }
      if (request.method() === "PUT") { engine.settings = request.postDataJSON(); engine.version++; engine.writes++ }
      return route.fulfill({ json: { ok: true, settings: engine.settings, source: "file", loadState: "file", writable: true, revision: `r${engine.version}`, runtimeInventoryPending: false, error: null } })
    }
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  return { page, engine }
}

async function openBrowserSettings(t: test.TestContext) {
  const { page, engine } = await openSettings(t, "browser")
  const site = page.getByTestId("codevalanche-browser-settings-site-override")
  await site.waitFor()
  return { page, engine, site, toggle: page.getByTestId("codevalanche-browser-settings").getByRole("switch").first() }
}

test("a save the engine could not write keeps every saved choice on screen and the next one saves", async t => {
  const { page, engine, site, toggle } = await openBrowserSettings(t)
  const before = await toggle.isChecked()
  engine.failing = true
  await toggle.click()
  await page.getByRole("alert").first().waitFor()
  assert.ok(engine.failures > 0)
  assert.equal(await site.count(), 1, "the blocked site is still saved, so it stays in the list")
  assert.equal(await toggle.isChecked(), before, "the switch shows what is saved")
  engine.failing = false
  await toggle.click()
  await page.waitForFunction(([on]) => document.querySelector('[data-testid="codevalanche-browser-settings"] [role=switch]')?.getAttribute("aria-checked") === on, [String(!before)])
  assert.equal(engine.writes, 1)
  assert.equal(engine.settings.browser.siteOverrides.length, 1)
})

test("a refresh that fails does not replace the open page with factory settings", async t => {
  const { page, engine, site, toggle } = await openBrowserSettings(t)
  engine.failing = true
  await page.evaluate(() => window.dispatchEvent(new Event("codevalanche-desktop-settings-changed")))
  await page.waitForFunction(() => performance.now() > 0)
  while (engine.failures === 0) await page.evaluate(() => new Promise(requestAnimationFrame))
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  assert.equal(await site.count(), 1)
  assert.equal(await toggle.isEnabled(), true)
})

test("Restore defaults that could not be saved says so, and a second try restores", async t => {
  const { page, engine } = await openSettings(t, "browser", { showFullUrl: true })
  const card = page.locator("section.cv-card").filter({ has: page.locator('[id^="codevalanche-restore-defaults-"]') })
  await card.getByRole("button", { name: copy["settings.common.restoreDefaults"], exact: true }).click()
  engine.failing = true
  await card.getByRole("button", { name: copy["settings.restore.restore1Preference"], exact: true }).click()
  await card.getByRole("alert").waitFor()
  assert.match(await card.getByRole("alert").innerText(), new RegExp(copy["settings.restore.codevalancheCouldNotRestoreTheseDefaults"].replace(/[.]/gu, "[.]"), "u"))
  assert.equal(engine.settings.browser.showFullUrl, true)
  engine.failing = false
  await card.getByRole("button", { name: copy["settings.common.restoreDefaults"], exact: true }).click()
  await card.getByRole("button", { name: copy["settings.restore.restore1Preference"], exact: true }).click()
  await card.waitFor({ state: "detached" })
  assert.equal(engine.settings.browser.showFullUrl, false)
  assert.equal(engine.settings.browser.siteOverrides.length, 1, "remembered sites are not a preference to reset")
})

test("a name typed just before Settings closes is saved, once", async t => {
  const { page, engine } = await openSettings(t, "general")
  const name = page.locator("#codevalanche-profile-full-name")
  await name.fill("Ada Lovelace")
  await page.keyboard.press("Escape")
  await name.waitFor({ state: "detached" })
  for (let frame = 0; frame < 120; frame++) await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.equal(engine.settings.profile?.fullName, "Ada Lovelace")
  assert.equal(engine.writes, 1)
})
