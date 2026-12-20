import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  createDefaultCodevalancheDesktopSettings,
  mergeCodevalancheDesktopSettingsBackup,
  parseCodevalancheDesktopSettingsBackup,
  redactCodevalancheDesktopSettings,
  validateCodevalancheDesktopSettings,
  type CodevalancheDesktopSettings,
} from "../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  createDefaultCodevalancheDesktopLocalizationSettings,
  normalizeCodevalancheDesktopLocalizationSettings,
} from "../../lib/desktop/localization/codevalancheDesktopLocalizationSettings.ts"
import {
  CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY,
} from "../../lib/desktop/codevalancheDesktopSettingsRestoreDefaults.ts"

/**
 * The interface language and the clock live in the settings file, and NOWHERE
 * ELSE.
 *
 * The defect this guards is a second writer. Time format used to live in the
 * appearance store, in this window's local storage; the language section now
 * owns it in `settings.json`. If the Appearance panel still wrote it, two
 * surfaces would race for one preference and the loser would be whichever the
 * user touched first.
 */

const REPO_ROOT = path.join(import.meta.dirname, "../..")

const read = (relative: string) => readFileSync(path.join(REPO_ROOT, relative), "utf8")

test("a new install follows the machine for both preferences", () => {
  const defaults = createDefaultCodevalancheDesktopSettings()
  assert.deepEqual(defaults.localization, { uiLocale: "system", timeFormat: "system" })
  assert.deepEqual(createDefaultCodevalancheDesktopLocalizationSettings(), { uiLocale: "system", timeFormat: "system" })
})

test("a malformed block normalizes rather than refusing the whole settings file", () => {
  // The same reasoning as `composer`: a bad value here costs one re-pick, while
  // refusing the file would cost every configured provider.
  for (const bad of [undefined, null, "ro", 7, [], { uiLocale: "klingon", timeFormat: "half-past" }]) {
    assert.deepEqual(normalizeCodevalancheDesktopLocalizationSettings(bad), {
      uiLocale: "system",
      timeFormat: "system",
    })
  }
  assert.deepEqual(normalizeCodevalancheDesktopLocalizationSettings({ uiLocale: "ro", timeFormat: "24-hour" }), {
    uiLocale: "ro",
    timeFormat: "24-hour",
  })

  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    localization: { uiLocale: "klingon", timeFormat: "half-past" } as never,
  }
  assert.deepEqual(validateCodevalancheDesktopSettings(settings), { valid: true })

  // Only a shape normalization cannot survive is refused.
  const broken = validateCodevalancheDesktopSettings({
    ...createDefaultCodevalancheDesktopSettings(),
    localization: ["ro"] as never,
  })
  assert.equal(broken.valid, false)
})

test("the block survives a save round-trip through the API projection", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    localization: { uiLocale: "ro", timeFormat: "24-hour" },
  }
  const redacted = redactCodevalancheDesktopSettings(settings)
  assert.deepEqual(redacted.localization, { uiLocale: "ro", timeFormat: "24-hour" })

  const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(redacted))
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.settings?.localization, { uiLocale: "ro", timeFormat: "24-hour" })
})

test("an older client that does not know the field cannot erase it", () => {
  // The PUT REBUILDS the settings object, so a field nobody names is dropped
  // and the save still answers ok. That is how a preference silently reverts.
  const current: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    localization: { uiLocale: "ro", timeFormat: "24-hour" },
  }
  const olderClientBody = { ...createDefaultCodevalancheDesktopSettings() } as CodevalancheDesktopSettings
  delete (olderClientBody as Record<string, unknown>).localization

  const merged = mergeCodevalancheDesktopSettingsBackup(current, olderClientBody)
  assert.deepEqual(
    merged.localization,
    { uiLocale: "ro", timeFormat: "24-hour" },
    "saving an unrelated preference from an older window must not reset the interface language",
  )

  const explicit = mergeCodevalancheDesktopSettingsBackup(current, {
    ...olderClientBody,
    localization: { uiLocale: "system", timeFormat: "12-hour" },
  })
  assert.deepEqual(explicit.localization, { uiLocale: "system", timeFormat: "12-hour" })
})

test("Restore defaults owns both preferences from the settings file, and Appearance no longer claims the clock", () => {
  const general = CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY.general
  assert.equal(general.kind, "keys")
  const generalKeys = general.kind === "keys" ? general.keys : []
  const localizationKeys = generalKeys.filter((key) => key.id.startsWith("localization."))
  assert.deepEqual(
    localizationKeys.map((key) => key.id).sort(),
    ["localization.timeFormat", "localization.uiLocale"],
  )
  for (const key of localizationKeys) {
    assert.equal(key.store, "desktopSettings", "both preferences live in the settings file")
  }

  const appearance = CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY.appearance
  const appearanceKeys = appearance.kind === "keys" ? appearance.keys : []
  assert.ok(
    !appearanceKeys.some((key) => key.id.includes("timestampFormat")),
    "restoring Appearance must not reach a projection of the settings file",
  )
})

test("nothing persists the interface language or the clock outside the settings authority", () => {
  // A `localStorage` key or a second JSON file for either preference would be a
  // parallel source of truth, and the one that loses a race is the one the user
  // just clicked.
  for (const relative of [
    "lib/localization/codevalancheLocaleCatalog.ts",
    "lib/localization/codevalancheLocaleResolution.ts",
    "lib/localization/codevalancheTimeFormat.ts",
    "lib/localization/codevalancheLocalizationRuntime.ts",
    "lib/desktop/localization/codevalancheDesktopLocalizationSettings.ts",
    "app/studio/settings/_components/CodevalancheDesktopSettingsLanguageSection.tsx",
  ]) {
    const source = read(relative)
    assert.ok(!/localStorage/.test(source), `${relative} must not persist a localization preference in local storage`)
    assert.ok(!/writeFile|fs\/promises/.test(source), `${relative} must not write a second settings file`)
  }

  // The schema adapter delegates to the existing revision-checked settings PUT.
  assert.match(read("app/studio/settings/_components/codevalancheSettingsSchema.ts"), /localization: group\("general", normalizeCodevalancheDesktopLocalizationSettings/);
  const dialog = read("app/studio/_components/CodevalancheStudioSettingsDialog.tsx")
  assert.match(
    dialog,
    /writeDesktopPreference\("localization", next/,
    "the language section must save through saveCodevalancheDesktopSettings like every other preference",
  )
  // The publish now lives in the dialog's one fenced write path, which every
  // section shares, so the guarantee is stated in two halves: the language
  // handler goes through that path, and that path publishes an accepted write.
  assert.match(
    dialog,
    /async function writeDesktopPreference[\s\S]*?writeDesktopSettingsThroughFence\(/,
    "the language save must go through the dialog's one fenced write path",
  )
  assert.match(
    dialog,
    /async function writeDesktopSettingsThroughFence[\s\S]*?publishCodevalancheDesktopSettingsChanged\(\)/,
    "a save that does not publish leaves the rest of the product on the old language until restart",
  )
  assert.match(
    dialog,
    /handleDesktopLocalizationChange[\s\S]*?refreshCodevalancheLocalization\(\)/,
    "the localization runtime in the other React tree must be refreshed by the accepted save",
  )
})

test("the appearance store is a one-way projection target, never a second writer", () => {
  const panel = read("app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx")
  assert.ok(
    !/setCodevalancheTimestampFormat/.test(panel),
    "the Appearance panel must not write the clock any more",
  )

  const runtime = read("lib/localization/codevalancheLocalizationRuntime.ts")
  assert.match(
    runtime,
    /projectTimestampFormat/,
    "the settings authority must push its value into the legacy store, or surfaces that read it would ignore the setting",
  )
  assert.ok(
    !/saveCodevalancheDesktopSettings/.test(runtime),
    "the runtime reads the authority; it must never write it",
  )
})
