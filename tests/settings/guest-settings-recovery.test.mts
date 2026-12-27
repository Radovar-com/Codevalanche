import test from "node:test"
import assert from "node:assert/strict"
import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import {
  readCodevalancheDesktopValidatedSettings, rememberCodevalancheDesktopValidatedSettings,
} from "../../lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { loadCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettingsLoader.ts"
import {
  fetchCodevalancheDesktopSettings, isCodevalancheDesktopSettingsFileDamaged,
  saveCodevalancheDesktopSettings,
  restoreCodevalancheDesktopDamagedSettings, readObservedCodevalancheDesktopSettingsFileDamage,
} from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"

const settings = createDefaultCodevalancheDesktopSettings()
const response = (body: object, status = 200) => Response.json({ ok: true, settings, writable: true, ...body }, { status })

test("Guest settings distinguish a future document, damaged JSON and a transient reader", async () => {
  for (const schemaVersion of ["2.0.0", 2]) {
    const loaded = await loadCodevalancheDesktopSettings({
      readText: async () => JSON.stringify({ schemaVersion, providers: [], defaultModelPreference: { future: true } }),
    })
    assert.equal(loaded.state, "read_failed")
    assert.equal(loaded.error, "settings_schema_unsupported")
  }
  assert.equal((await loadCodevalancheDesktopSettings({ readText: async () => "{broken" })).state, "invalid_file")
  assert.equal((await loadCodevalancheDesktopSettings({ readText: async () => { throw new Error("busy") } })).state, "read_failed")
})

test("the loader refuses oversized input before trying to diagnose corruption", async () => {
  const result = await loadCodevalancheDesktopSettings({ readText: async () => "{" + "é".repeat(16 * 1024 * 1024) })
  assert.equal(result.state, "read_failed")
})

test("the loader parses one document for validation and saved language", async t => {
  const raw = JSON.stringify({ ...settings, localization: { uiLocale: "ro", timeFormat: "system" } })
  const parse = t.mock.method(JSON, "parse")
  const result = await loadCodevalancheDesktopSettings({ readText: async () => raw })
  assert.equal(result.state, "file")
  assert.equal(result.settings.localization?.uiLocale, "ro")
  assert.equal(parse.mock.calls.filter(call => call.arguments[0] === raw).length, 1)
})

test("HTTP success alone does not make fallback settings writable or prove corruption", async () => {
  for (const loadState of ["invalid_file", "read_failed"]) {
    const result = await fetchCodevalancheDesktopSettings(async () => response({ loadState }))
    assert.equal(result.ok, false)
    assert.equal(result.writable, false)
    assert.equal(isCodevalancheDesktopSettingsFileDamaged(result), loadState === "invalid_file")
  }
  for (const status of [400, 409, 503]) {
    const failure = await fetchCodevalancheDesktopSettings(async () => response({ loadState: "invalid_file" }, status))
    assert.equal(isCodevalancheDesktopSettingsFileDamaged(failure), false)
  }
  const future = await fetchCodevalancheDesktopSettings(async () => response({ loadState: "file", settings: { ...settings, schemaVersion: "2.0.0" } }))
  assert.equal(future.ok, false)
  assert.equal(future.error, "settings_schema_unsupported")
})

test("a failed profile read cannot leave a writable document on reopening Settings", async () => {
  const valid = await fetchCodevalancheDesktopSettings(async () => response({ loadState: "file", revision: "sample" }))
  const profile = "fixture\0guest"
  for (const loadState of ["invalid_file", "read_failed"]) {
    rememberCodevalancheDesktopValidatedSettings(profile, valid)
    const refused = await fetchCodevalancheDesktopSettings(async () => response({ loadState }))
    rememberCodevalancheDesktopValidatedSettings("another", refused)
    assert.equal(readCodevalancheDesktopValidatedSettings(profile), valid)
    rememberCodevalancheDesktopValidatedSettings(profile, refused)
    assert.equal(readCodevalancheDesktopValidatedSettings(profile), null)
  }
})

test("the three distinct Settings notices have localized copy in every language", async () => {
  const bundles = await listCodevalancheLocaleBundles()
  assert.ok(bundles.length >= 18)
  for (const { locale, messages } of bundles) {
    const copy = [messages["settings.localModels.modelSettings.unsupportedSaved"],
      messages["settings.damagedFile.title"], messages["settings.dialog.couldNotLoadDesktopSettings"]]
    assert.ok(copy.every(text => typeof text === "string" && text.trim().length), locale)
    assert.equal(new Set(copy).size, 3, locale)
  }
})

test("a Guest read retries a transient disk error once and does not retry an incompatible version", async () => {
  let reads = 0
  const result = await fetchCodevalancheDesktopSettings(async () => ++reads === 1
    ? response({ loadState: "invalid_file", error: "settings_file_read_failed" })
    : response({ loadState: "file" }))
  assert.equal(result.ok, true)
  assert.equal(reads, 2)
  const refused = await fetchCodevalancheDesktopSettings(async () => {
    reads++
    return response({ loadState: "read_failed", error: "settings_schema_unsupported" })
  })
  assert.equal(reads, 3)
  assert.equal(refused.loadState, "read_failed")
  assert.equal(readObservedCodevalancheDesktopSettingsFileDamage(), false)
})

test("a half-written file is read again by its code, whatever the engine's English says", async () => {
  let reads = 0
  const result = await fetchCodevalancheDesktopSettings(async () => ++reads === 1
    ? response({ loadState: "invalid_file", error: "a reworded sentence", loadError: "settings_json_invalid" })
    : response({ loadState: "file" }))
  assert.equal(result.ok, true)
  assert.equal(reads, 2)
  const damaged = await fetchCodevalancheDesktopSettings(async () => {
    reads++
    return response({ loadState: "invalid_file", error: "a reworded sentence", loadError: "settings_json_invalid" })
  })
  assert.equal(reads, 4)
  assert.equal(damaged.loadState, "invalid_file")
})

test("a reset needs a confirmed backup and an actual saved document", async () => {
  const valid = { source: "file", loadState: "file", backupFileName: "settings.json.corrupt-123-sample" }
  for (const reply of [{ ...valid, backupFileName: null }, { ...valid, loadState: "read_failed" }, { ...valid, backupFileName: "../private" }]) {
    assert.equal((await restoreCodevalancheDesktopDamagedSettings(async () => response(reply))).ok, false)
  }
  assert.equal((await restoreCodevalancheDesktopDamagedSettings(async () => response(valid))).ok, true)
})

test("a PUT refusal retains the incompatible schema explanation", async () => {
  const result = await saveCodevalancheDesktopSettings(settings, async () => response({
    ok: false, loadState: "read_failed", error: "settings_unavailable", loadError: "settings_schema_unsupported",
  }, 409))
  assert.equal(result.ok, false)
  assert.equal(result.writable, false)
  assert.equal(result.error, "settings_schema_unsupported")
})
