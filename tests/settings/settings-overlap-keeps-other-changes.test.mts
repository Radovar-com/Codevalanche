import assert from "node:assert/strict"
import test from "node:test"
import { createDefaultCodevalancheDesktopSettings, type CodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  fetchCodevalancheDesktopSettings,
  resetCodevalancheDesktopSettingsRevisionForTesting,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsFetch,
} from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import type { CodevalancheDesktopBrowserSettings } from "../../lib/desktop/settings/browserSettings.ts"

/** The Settings route's compare-and-set over one document. */
function settingsHost(browser: Partial<CodevalancheDesktopBrowserSettings> = {}) {
  const defaults = createDefaultCodevalancheDesktopSettings()
  const host = {
    document: { ...defaults, browser: { ...defaults.browser, ...browser } } as CodevalancheDesktopSettings,
    revision: 1,
    writes: 0,
    change(update: (settings: CodevalancheDesktopSettings) => CodevalancheDesktopSettings) {
      host.document = update(structuredClone(host.document))
      host.revision += 1
    },
    fetch: (async (_input, init) => {
      const answer = (ok: boolean, error: string | null) => ({
        ok, status: ok ? 200 : 409,
        json: async () => ({
          ok, error, settings: structuredClone(host.document), providerReadiness: [], source: "file",
          loadState: "file", settingsPath: "/profile/settings.json", writable: true, revision: `r${host.revision}`,
        }),
      })
      if (init?.method !== "PUT") return answer(true, null)
      const expected = init.headers?.["x-codevalanche-settings-revision"]
      if (expected && expected !== `r${host.revision}`) return answer(false, "settings_revision_conflict")
      host.document = JSON.parse(init.body!) as CodevalancheDesktopSettings
      host.revision += 1
      host.writes += 1
      return answer(true, null)
    }) satisfies CodevalancheDesktopSettingsFetch,
  }
  return host
}

const site = (origin: string, openWebsites: "allow" | "block") => ({ origin, openWebsites, downloads: "inherit" as const })

test("a switch saved in Browser settings keeps the site blocked meanwhile from a conversation", async () => {
  resetCodevalancheDesktopSettingsRevisionForTesting()
  const host = settingsHost({ siteOverrides: [site("https://old.example", "allow")] })
  const open = await fetchCodevalancheDesktopSettings(host.fetch)
  host.change((settings) => ({ ...settings, browser: { ...settings.browser!, openWebsites: "ask",
    siteOverrides: [site("https://bad.example", "block")] } }))

  const saved = await saveCodevalancheDesktopSettings(
    { ...open.settings, browser: { ...open.settings.browser!, showFullUrl: true } }, host.fetch, { expectedRevision: open.revision })

  assert.equal(saved.ok, true)
  assert.equal(host.document.browser!.showFullUrl, true)
  assert.equal(host.document.browser!.openWebsites, "ask")
  assert.deepEqual(host.document.browser!.siteOverrides, [site("https://bad.example", "block")])
})

test("forgetting one site keeps the answers other windows gave for other sites", async () => {
  resetCodevalancheDesktopSettingsRevisionForTesting()
  const host = settingsHost({ siteOverrides: [site("https://one.example", "allow"), site("https://two.example", "allow")] })
  const open = await fetchCodevalancheDesktopSettings(host.fetch)
  host.change((settings) => ({ ...settings, browser: { ...settings.browser!,
    siteOverrides: [site("https://one.example", "allow"), site("https://two.example", "block"), site("https://three.example", "block")] } }))

  const saved = await saveCodevalancheDesktopSettings({ ...open.settings, browser: { ...open.settings.browser!,
    siteOverrides: [site("https://two.example", "allow")] } }, host.fetch, { expectedRevision: open.revision })

  assert.equal(saved.ok, true)
  assert.deepEqual(host.document.browser!.siteOverrides, [site("https://two.example", "block"), site("https://three.example", "block")])
})

test("a document this window can no longer compare with stays a conflict and writes nothing", async () => {
  resetCodevalancheDesktopSettingsRevisionForTesting()
  const host = settingsHost()
  const open = await fetchCodevalancheDesktopSettings(host.fetch)
  resetCodevalancheDesktopSettingsRevisionForTesting()
  host.change((settings) => ({ ...settings, browser: { ...settings.browser!, siteOverrides: [site("https://bad.example", "block")] } }))

  const saved = await saveCodevalancheDesktopSettings(
    { ...open.settings, browser: { ...open.settings.browser!, showFullUrl: true } }, host.fetch, { expectedRevision: open.revision })

  assert.equal(saved.ok, false)
  assert.equal(saved.error, "settings_revision_conflict")
  assert.equal(host.writes, 0)
  assert.deepEqual(host.document.browser!.siteOverrides, [site("https://bad.example", "block")])
})
