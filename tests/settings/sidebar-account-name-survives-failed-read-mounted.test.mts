import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { normalizeCodevalancheDesktopProfileSettings, updateCodevalancheDesktopAccountProfile } from "../../lib/desktop/settings/profileSettings.ts"

// The real account menu, session store and settings client; only the network is replaced.
// The failed read is an engine that is restarting: the connection dies on both attempts of the client.
test("the sidebar keeps the chosen account name when a later settings read fails", async (t) => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSidebarAccountMenu } from "./app/studio/_components/CodevalancheStudioSidebarAccountMenu"
      import { refreshCodevalancheSession } from "./lib/codevalanche/session/useCodevalancheSession"
      refreshCodevalancheSession().then(() => createRoot(document.querySelector("main")).render(
        <CodevalancheStudioSidebarAccountMenu onOpenSettingsSection={() => {}} onLogout={() => {}} />))
    ` },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic", format: "iife",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(8000)
  const session = { tenantId: "tenant_a", userId: "user_a", displayName: "Provider name", email: "person@example.com", authProvider: "google" }
  const defaults = createDefaultCodevalancheDesktopSettings()
  const named = (displayName: string) => ({ ...defaults, profile: updateCodevalancheDesktopAccountProfile(
    normalizeCodevalancheDesktopProfileSettings(defaults.profile), session, { displayName }) })
  let chosen = "Chosen name"
  let broken = false
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (path.endsWith("/session")) return route.fulfill({ json: { ok: true, session } })
    if (path === "/api/codevalanche-desktop/settings") return broken
      ? route.abort("connectionrefused")
      : route.fulfill({ json: { ok: true, settings: named(chosen), source: "file", loadState: "file", writable: true, revision: chosen, error: null } })
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const name = page.getByTestId("codevalanche-sidebar-account-name")
  await name.filter({ hasText: "Chosen name" }).waitFor()

  let started = 0
  let settled = 0
  page.on("request", () => { started += 1 })
  page.on("requestfailed", () => { settled += 1 })
  page.on("requestfinished", () => { settled += 1 })
  const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const changed = () => page.evaluate(() => window.dispatchEvent(new Event("codevalanche-desktop-settings-changed")))
  broken = true
  await changed()
  // Quiet means every read, and the retry it starts at once, has ended.
  for (let seen = -1; started < 2 || settled < started || seen !== started;) { seen = started; await frames() }
  assert.equal(await name.innerText(), "Chosen name", "a failed read is not a removed name")

  broken = false
  chosen = "New name"
  await changed()
  await name.filter({ hasText: "New name" }).waitFor()
})
