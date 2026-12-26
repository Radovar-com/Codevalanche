import assert from "node:assert/strict"
import test from "node:test"
import { createDefaultCodevalancheDesktopSettings, type CodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { normalizeCodevalancheDesktopVoiceSettings as voiceOf } from "../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"
import {
  fetchCodevalancheDesktopSettings,
  resetCodevalancheDesktopSettingsRevisionForTesting,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsFetch,
} from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"

/** Compare-and-set as the engine does it: desktop/domains/settings/src/store.rs:599-614 (409, current document). */
function engine() {
  let settings = createDefaultCodevalancheDesktopSettings()
  let version = 1
  const reply = (status: number, error: string | null) => ({
    ok: status < 400, status,
    json: async () => ({ ok: status < 400, settings: structuredClone(settings), source: "file", loadState: "file", writable: true, revision: `r${version}`, error }),
  })
  const fetchImpl: CodevalancheDesktopSettingsFetch = async (_url, init) => {
    if (init?.method !== "PUT") return reply(200, null)
    if (init.headers?.["x-codevalanche-settings-revision"] !== `r${version}`) return reply(409, "settings_revision_conflict")
    settings = JSON.parse(init.body!) as CodevalancheDesktopSettings
    version += 1
    return reply(200, null)
  }
  return {
    fetchImpl,
    read: () => settings,
    /** store_browser_consent.rs:9-45 and any other window write without telling this one. */
    changeElsewhere: (update: (current: CodevalancheDesktopSettings) => CodevalancheDesktopSettings) => { settings = update(settings); version += 1 },
  }
}

test.beforeEach(() => resetCodevalancheDesktopSettingsRevisionForTesting())

test("a site blocked for good while Settings was open survives the next browser switch", async () => {
  const host = engine()
  const opened = await fetchCodevalancheDesktopSettings(host.fetchImpl)
  const blocked = { origin: "https://bad.example", openWebsites: "block", downloads: "inherit" } as const
  host.changeElsewhere((s) => ({ ...s, browser: { ...s.browser, siteOverrides: [blocked] } }))
  const saved = await saveCodevalancheDesktopSettings(
    { ...opened.settings, browser: { ...opened.settings.browser, showFullUrl: true } },
    host.fetchImpl, { expectedRevision: opened.revision },
  )
  assert.equal(saved.ok, true)
  assert.equal(host.read().browser.showFullUrl, true)
  assert.deepEqual(host.read().browser.siteOverrides, [blocked])
  assert.deepEqual(saved.settings.browser.siteOverrides, [blocked])
})

test("the same choice changed in two places keeps the last one, and a removed optional choice stays removed", async () => {
  const host = engine()
  host.changeElsewhere((s) => ({ ...s, voice: { ...voiceOf(s.voice), holdToRecord: true } }))
  const opened = await fetchCodevalancheDesktopSettings(host.fetchImpl)
  host.changeElsewhere((s) => ({ ...s, voice: { ...voiceOf(s.voice), readRepliesAloud: !voiceOf(s.voice).readRepliesAloud }, browser: { ...s.browser, showFullUrl: true } }))
  const elsewhere = voiceOf(host.read().voice).readRepliesAloud
  const { holdToRecord: _off, ...voice } = voiceOf(opened.settings.voice)
  const saved = await saveCodevalancheDesktopSettings(
    { ...opened.settings, voice, browser: { ...opened.settings.browser, annotationScreenshots: "never" } },
    host.fetchImpl, { expectedRevision: opened.revision },
  )
  assert.equal(saved.ok, true)
  assert.equal(voiceOf(host.read().voice).holdToRecord, undefined)
  assert.equal(voiceOf(host.read().voice).readRepliesAloud, elsewhere)
  assert.equal(host.read().browser.showFullUrl, true)
  assert.equal(host.read().browser.annotationScreenshots, "never")
})

test("forgetting one site neither drops a site blocked meanwhile nor brings back one forgotten meanwhile", async () => {
  const host = engine()
  const site = (origin: string, openWebsites: "allow" | "block") => ({ origin, openWebsites, downloads: "inherit" }) as const
  host.changeElsewhere((s) => ({ ...s, browser: { ...s.browser, siteOverrides: [site("https://a.example", "allow"), site("https://c.example", "allow")] } }))
  const opened = await fetchCodevalancheDesktopSettings(host.fetchImpl)
  host.changeElsewhere((s) => ({ ...s, browser: { ...s.browser, siteOverrides: [site("https://c.example", "allow"), site("https://bad.example", "block")] } }))
  const saved = await saveCodevalancheDesktopSettings(
    { ...opened.settings, browser: { ...opened.settings.browser, siteOverrides: opened.settings.browser.siteOverrides.filter((row) => row.origin !== "https://c.example") } },
    host.fetchImpl, { expectedRevision: opened.revision },
  )
  assert.equal(saved.ok, true)
  assert.deepEqual(host.read().browser.siteOverrides, [site("https://bad.example", "block")])
})
