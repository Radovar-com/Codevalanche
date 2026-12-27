import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN as copy } from "../helpers/localizedTexts.mts"
import { shortcutMessages } from "../../lib/localization/codevalancheShortcutMessages.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"

async function mount(t: test.TestContext, contents: string, answer: (path: string) => { status?: number; json: unknown } | null, desktop?: unknown) {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic", define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const chrome = await chromium.launch({ headless: true })
  t.after(() => chrome.close())
  const page = await chrome.newPage({ locale: "en-US" })
  page.setDefaultTimeout(8000)
  await page.route("**/*", route => {
    const url = new URL(route.request().url())
    if (url.pathname === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (url.pathname.endsWith("/session")) return route.fulfill({ json: { ok: true, session: { tenantId: "fixture", userId: "guest", isGuest: true } } })
    return route.fulfill(answer(url.pathname) ?? { status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  if (desktop) await page.evaluate(desktop as string)
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  return page
}

test("a project's Git choices stay on screen when reading them again fails", async t => {
  const app = createDefaultCodevalancheDesktopSettings().git!
  const engine = { failing: false, reads: 0 }
  const page = await mount(t, `
    import {createRoot} from "react-dom/client"
    import {CodevalancheDesktopSettingsWorkspaceGitCard} from "../../app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection"
    import {refreshCodevalancheSession} from "../../lib/codevalanche/session/useCodevalancheSession"
    import {buildCodevalancheDesktopSettingsProfileKey} from "../../lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"
    refreshCodevalancheSession().then(session => {
      window.appGitChanged = git => window.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed", { detail: {
        settingsProfileKey: buildCodevalancheDesktopSettingsProfileKey({ tenantId: "fixture", userId: "guest", isGuest: true, ...(session?.session ?? session) }), settingsResult: { ok: true, settings: { git } } } }))
      createRoot(document.querySelector("main")).render(<CodevalancheDesktopSettingsWorkspaceGitCard workspaceId="w1" workspaceName="Demo" disabled={false}/>)
    })
  `, path => {
    if (!path.endsWith("/workspaces/w1/git")) return null
    engine.reads++
    // git_settings.rs:73-82 answers the document; an unreadable settings file is an error with no document.
    if (engine.failing) return { status: 500, json: { ok: false, error: "settings_unavailable" } }
    return { json: { ok: true, settings: { app, effective: { ...app, branchPrefix: "team/" }, overrides: { branchPrefix: "team/" }, sources: Object.fromEntries(Object.keys(app).map(key => [key, key === "branchPrefix" ? "workspace" : "app"])) } } }
  })
  const card = page.getByTestId("git-workspace-settings")
  const fields = card.locator('[data-testid^="git-workspace-setting"]')
  await fields.first().waitFor()
  const shown = await fields.count()
  engine.failing = true
  await page.evaluate(git => (window as unknown as { appGitChanged(git: unknown): void }).appGitChanged(git), { ...app, branchPrefix: "other/" })
  await card.getByRole("alert").waitFor()
  assert.equal(engine.reads, 2)
  assert.equal(await fields.count(), shown, "what the project has saved is still there")
})

/** The host keeps the keymap; `set` answers a receipt, or a refusal when it could not write (commands/mod.rs menu_keymap_set). */
async function openVoice(t: test.TestContext) {
  const page = await mount(t, `
    import {createRoot} from "react-dom/client"
    import {CodevalancheDesktopSettingsVoiceSection} from "../../app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection"
    createRoot(document.querySelector("main")).render(<CodevalancheDesktopSettingsVoiceSection/>)
  `, () => null, `(() => {
    window.keymapHost = { failing: false, keymap: { "voice-mode": { chord: { modifiers: ["mod", "shift"], key: "y" }, condition: { context: "composerFocus", negated: false } } } }
    window.codevalancheDesktop = { enabled: true, platform: "windows", capabilities: { menuKeymap: true }, menuKeymap: {
      get: async () => ({ ok: true, overrides: {}, keymap: window.keymapHost.keymap }),
      set: async (overrides, keymap) => {
        if (window.keymapHost.failing) return { ok: false, persisted: false, count: 0, keymapCount: 0 }
        window.keymapHost.keymap = structuredClone(keymap)
        return { ok: true, persisted: true, count: Object.keys(overrides).length, keymapCount: Object.keys(keymap).length }
      } } }
  })()`)
  await page.locator("summary").last().click()
  const record = async () => {
    await page.getByTestId("codevalanche-voice-shortcut-change").click()
    await page.getByTestId("codevalanche-shortcut-recorder").press("Control+Shift+U")
  }
  const host = () => page.evaluate(() => (window as unknown as { keymapHost: { failing: boolean; keymap: Record<string, { chord: { key: string }; condition: unknown }> } }).keymapHost.keymap["voice-mode"])
  await page.getByRole("button", { name: copy["common.reset" as keyof typeof copy] ?? "Reset", exact: true }).waitFor()
  return { page, record, host }
}

test("new voice keys keep where the person chose the shortcut to work", async t => {
  const { page, record, host } = await openVoice(t)
  await record()
  await page.waitForFunction(() => (window as unknown as { keymapHost: { keymap: Record<string, { chord: { key: string } }> } }).keymapHost.keymap["voice-mode"]?.chord.key.toLowerCase() === "u")
  assert.deepEqual((await host())!.condition, { context: "composerFocus", negated: false })
  assert.equal(await page.getByText(shortcutMessages("en").saveFailed).count(), 0)
})

test("voice keys that could not be saved say so, and a second try saves", async t => {
  const { page, record, host } = await openVoice(t)
  await page.evaluate(() => { (window as unknown as { keymapHost: { failing: boolean } }).keymapHost.failing = true })
  await record()
  await page.getByText(shortcutMessages("en").saveFailed).waitFor()
  assert.equal((await host())!.chord.key.toLowerCase(), "y")
  await page.evaluate(() => { (window as unknown as { keymapHost: { failing: boolean } }).keymapHost.failing = false })
  await record()
  await page.waitForFunction(() => (window as unknown as { keymapHost: { keymap: Record<string, { chord: { key: string } }> } }).keymapHost.keymap["voice-mode"]?.chord.key.toLowerCase() === "u")
  assert.equal(await page.getByText(shortcutMessages("en").saveFailed).count(), 0)
})
