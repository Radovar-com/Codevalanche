import assert from "node:assert/strict"
import test from "node:test"

import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  fetchCodevalancheDesktopSettings,
  resetCodevalancheDesktopSettingsRevisionForTesting,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsFetch,
} from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"

type Settings = ReturnType<typeof createDefaultCodevalancheDesktopSettings>

/** One settings file with a compare-and-set, as the engine keeps it. */
function settingsFile(t: test.TestContext) {
  resetCodevalancheDesktopSettingsRevisionForTesting()
  t.after(resetCodevalancheDesktopSettingsRevisionForTesting)
  const file = { settings: createDefaultCodevalancheDesktopSettings(), version: 1, writes: 0 }
  const answer = (status: number, extra: object = {}) => ({ ok: status < 400, status, json: async () => structuredClone({
    ok: status < 400, settings: file.settings, source: "file", loadState: "file", writable: true, revision: `r${file.version}`, ...extra,
  }) })
  const transport: CodevalancheDesktopSettingsFetch = async (_url, init) => {
    if (init?.method !== "PUT") return answer(200)
    const expected = init.headers?.["x-codevalanche-settings-revision"]
    if (expected && expected !== `r${file.version}`) return answer(409, { error: "settings_revision_conflict" })
    file.settings = JSON.parse(init.body!) as Settings
    file.version += 1
    file.writes += 1
    return answer(200)
  }
  /** Another writer: the agent's question in a conversation, another window. */
  const elsewhere = (change: (settings: Settings) => Settings) => {
    file.settings = change(structuredClone(file.settings))
    file.version += 1
  }
  return { file, transport, elsewhere }
}

const blocked = { origin: "https://blocked.example", openWebsites: "block", downloads: "inherit" } as const
const allowed = { origin: "https://allowed.example", openWebsites: "allow", downloads: "inherit" } as const
const withBrowser = (settings: Settings, browser: Partial<NonNullable<Settings["browser"]>>): Settings =>
  ({ ...settings, browser: { ...settings.browser!, ...browser } })

test("a site blocked from the agent's question survives another Browser switch saved from older settings", async (t) => {
  const { file, transport, elsewhere } = settingsFile(t)
  const shown = await fetchCodevalancheDesktopSettings(transport)
  elsewhere((settings) => withBrowser(settings, { openWebsites: "block", siteOverrides: [blocked] }))
  const saved = await saveCodevalancheDesktopSettings(withBrowser(shown.settings, { showFullUrl: true }), transport, { expectedRevision: shown.revision })
  assert.equal(saved.ok, true)
  assert.equal(file.settings.browser!.showFullUrl, true)
  assert.equal(file.settings.browser!.openWebsites, "block")
  assert.deepEqual(file.settings.browser!.siteOverrides, [blocked])
})

test("removing one remembered site keeps the one blocked meanwhile, and a row changed meanwhile", async (t) => {
  const { file, transport, elsewhere } = settingsFile(t)
  const changing = { origin: "https://changing.example", openWebsites: "allow", downloads: "inherit" } as const
  file.settings = withBrowser(file.settings, { siteOverrides: [allowed, changing] })
  const shown = await fetchCodevalancheDesktopSettings(transport)
  const nowBlocked = { ...changing, openWebsites: "block" } as const
  elsewhere((settings) => withBrowser(settings, { siteOverrides: [allowed, nowBlocked, blocked] }))
  const saved = await saveCodevalancheDesktopSettings(withBrowser(shown.settings, { siteOverrides: [] }), transport, { expectedRevision: shown.revision })
  assert.equal(saved.ok, true)
  assert.deepEqual(file.settings.browser!.siteOverrides, [nowBlocked, blocked])
})

test("two connections changed from the same settings both keep their change", async (t) => {
  const { file, transport, elsewhere } = settingsFile(t)
  const [first, second] = file.settings.providers.map((provider) => provider.providerId)
  const switched = (settings: Settings, id: string) => ({ ...settings, providers: settings.providers.map((provider) =>
    provider.providerId === id ? { ...provider, enabled: !provider.enabled } : provider) })
  const before = new Map(file.settings.providers.map((provider) => [provider.providerId, provider.enabled]))
  const shown = await fetchCodevalancheDesktopSettings(transport)
  elsewhere((settings) => switched(settings, first!))
  assert.equal((await saveCodevalancheDesktopSettings(switched(shown.settings, second!), transport, { expectedRevision: shown.revision })).ok, true)
  assert.deepEqual(file.settings.providers.filter((provider) => provider.enabled !== before.get(provider.providerId)).map((provider) => provider.providerId), [first, second])
})

test("a save made on settings this window no longer has is refused, not written over everything", async (t) => {
  const { file, transport, elsewhere } = settingsFile(t)
  const shown = await fetchCodevalancheDesktopSettings(transport)
  elsewhere((settings) => withBrowser(settings, { openWebsites: "block" }))
  resetCodevalancheDesktopSettingsRevisionForTesting()
  const saved = await saveCodevalancheDesktopSettings(withBrowser(shown.settings, { showFullUrl: true }), transport, { expectedRevision: shown.revision })
  assert.equal(saved.ok, false)
  assert.equal(saved.error, "settings_revision_conflict")
  assert.equal(file.writes, 0)
  // It carries the current settings, so the same choice made again is saved on them.
  assert.equal((await saveCodevalancheDesktopSettings(withBrowser(saved.settings, { showFullUrl: true }), transport, { expectedRevision: saved.revision })).ok, true)
  assert.equal(file.settings.browser!.openWebsites, "block")
})
