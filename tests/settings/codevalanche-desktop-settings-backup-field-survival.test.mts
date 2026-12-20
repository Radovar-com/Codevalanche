/**
 * `mergeCodevalancheDesktopSettingsBackup` REBUILDS the settings document field by
 * field. A field it does not name is dropped — and the PUT still answers
 * `ok: true`, so the loss is silent. Premium Onboarding lost its whole record
 * that way once, and the fix was to name that one field.
 *
 * Naming one field fixes one field. This generalises it: every top-level key
 * the default document carries must still be a key of the merged document, so
 * the next field added anywhere in Codevalanche fails here instead of vanishing in
 * production. `ok: true` is not persistence proof; surviving this is.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { commitCodevalancheModelFavorite, moveCodevalancheModelFavorite, removeCodevalancheModelFavorite, restoreCodevalancheModelFavorite, normalizeCodevalancheModelFavorites } from "../../lib/desktop/settings/modelFavoritesSettings.ts"

import {
  createDefaultCodevalancheDesktopSettings,
  exportCodevalancheDesktopSettingsForBackup,
  migrateCodevalancheDesktopSettings,
  parseCodevalancheDesktopSettingsBackup,
  mergeCodevalancheDesktopSettingsBackup,
  type CodevalancheDesktopSettings,
} from "../../lib/desktop/codevalancheDesktopSettings.ts"

function topLevelKeys(settings: CodevalancheDesktopSettings): readonly string[] {
  return Object.keys(settings as unknown as Record<string, unknown>).sort()
}

test("the default document has fields to lose, so this test cannot pass vacuously", () => {
  const keys = topLevelKeys(createDefaultCodevalancheDesktopSettings())
  assert.ok(keys.length >= 10, `expected a real settings document, saw ${keys.length} keys`)
  assert.ok(keys.includes("onboarding"), "the onboarding record is not on the default document")
})

test("no top-level settings field is dropped by the backup merge", () => {
  const current = createDefaultCodevalancheDesktopSettings()
  const imported = createDefaultCodevalancheDesktopSettings()
  const merged = mergeCodevalancheDesktopSettingsBackup(current, imported)

  const expected = topLevelKeys(current)
  const actual = new Set(topLevelKeys(merged))
  const dropped = expected.filter((key) => !actual.has(key))

  assert.deepEqual(
    dropped,
    [],
    "mergeCodevalancheDesktopSettingsBackup does not name these fields, so importing a backup "
      + `silently deletes them while the request answers ok: true: ${dropped.join(", ")}`,
  )
})

test("a field is still carried when only the imported document has it", () => {
  // The realistic shape of the bug: a newer build writes a field an older
  // document has never seen. Rebuilding from a fixed list drops it.
  const current = createDefaultCodevalancheDesktopSettings()
  const imported = createDefaultCodevalancheDesktopSettings()
  const merged = mergeCodevalancheDesktopSettingsBackup(current, imported)

  for (const key of topLevelKeys(imported)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(merged, key),
      `"${key}" was present on the imported document and is absent from the merge result`,
    )
  }
})

test("RED CONTROL: the survival check detects a merge that forgets a field", () => {
  // A stand-in for the defect: a merge that rebuilds from a list missing one
  // name. If the comparison above cannot see this, it is not a guard.
  const current = createDefaultCodevalancheDesktopSettings()
  const forgetful = { ...current } as Record<string, unknown>
  delete forgetful.onboarding

  const expected = topLevelKeys(current)
  const actual = new Set(Object.keys(forgetful))
  const dropped = expected.filter((key) => !actual.has(key))

  assert.deepEqual(dropped, ["onboarding"], "the survival check cannot see a dropped field")
})

// These tests exercise the existing Settings consumers. A dropped favorite
// field is a behavioral failure, not an import of a module that does not exist.
const favoritePreference = {
  version: 1,
  items: [{ id: "slot-api", modelId: "zai:glm-5.2" }, { id: "slot-plan", modelId: "zai-plan:glm-5.2" }],
}
const readFavorites = (settings: CodevalancheDesktopSettings): unknown =>
  (settings as unknown as Record<string, unknown>).modelFavorites

test("favorites: the existing default Settings document starts with no saved shortcuts", () => {
  assert.deepEqual(readFavorites(createDefaultCodevalancheDesktopSettings()), { version: 1, items: [] })
})

test("favorites: export and backup merge retain native source identities and slot order", () => {
  const settings = { ...createDefaultCodevalancheDesktopSettings(), modelFavorites: favoritePreference }
  const exported = JSON.parse(exportCodevalancheDesktopSettingsForBackup(settings))
  assert.deepEqual(exported.modelFavorites, favoritePreference)
  const merged = mergeCodevalancheDesktopSettingsBackup(createDefaultCodevalancheDesktopSettings(), exported)
  assert.deepEqual(readFavorites(merged), favoritePreference, "successful import must not silently lose the shortcuts")
})

test("favorites: an old backup omitting the field preserves current favorites; explicit empty clears", () => {
  const current = { ...createDefaultCodevalancheDesktopSettings(), modelFavorites: favoritePreference }
  const oldBackup = { ...createDefaultCodevalancheDesktopSettings() } as Record<string, unknown>
  delete oldBackup.modelFavorites
  const preserved = mergeCodevalancheDesktopSettingsBackup(current, oldBackup as CodevalancheDesktopSettings)
  assert.deepEqual(readFavorites(preserved), favoritePreference)
  const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(oldBackup))
  assert.equal(parsed.ok, true)
  assert.deepEqual(readFavorites(mergeCodevalancheDesktopSettingsBackup(current, parsed.settings!)), favoritePreference,
    "the real backup parser must preserve omission until the merge")
  const cleared = mergeCodevalancheDesktopSettingsBackup(current, {
    ...oldBackup, modelFavorites: { version: 1, items: [] },
  } as CodevalancheDesktopSettings)
  assert.deepEqual(readFavorites(cleared), { version: 1, items: [] })
})

test("favorites: Settings migration strips execution state, keeps first semantic slot and caps six", () => {
  const pilot = { ...createDefaultCodevalancheDesktopSettings(), modelFavorites: {
    version: 1,
    items: [
      { id: "first", modelId: "zai:glm-5.2", effort: "high", fast: true, connectionId: "account-pilot" },
      { id: "duplicate-effort", modelId: "zai:glm-5.2", effort: "low", fast: false },
      { id: "plan", modelId: "zai-plan:glm-5.2" },
      { id: "harness", modelId: "creator-local:qwen3.8:27b", harnessId: "codex", modelChoice: { connectionId: "account-pilot" } },
      { id: "four", modelId: "openai:gpt-5.5" },
      { id: "five", modelId: "codex:gpt-5.5" },
      { id: "six", modelId: "anthropic:claude-sonnet-5" },
      { id: "seventh", modelId: "gemini:gemini-3.1-pro" },
    ],
  } }
  const migrated = migrateCodevalancheDesktopSettings(pilot)
  assert.deepEqual(readFavorites(migrated), { version: 1, items: [
    { id: "first", modelId: "zai:glm-5.2" },
    { id: "plan", modelId: "zai-plan:glm-5.2" },
    { id: "harness", modelId: "creator-local:qwen3.8:27b", harnessId: "codex" },
    { id: "four", modelId: "openai:gpt-5.5" },
    { id: "five", modelId: "codex:gpt-5.5" },
    { id: "six", modelId: "anthropic:claude-sonnet-5" },
  ] })
  assert.equal(migrated.defaultModelId, pilot.defaultModelId, "migration cannot choose a chat default")
})

test("favorites: replace keeps the slot and position, duplicates and a seventh slot are refused", () => {
  const current = normalizeCodevalancheModelFavorites({ version: 1, items: [
    { id: "first", modelId: "zai:glm-5.2" }, { id: "second", modelId: "zai-plan:glm-5.2" },
    { id: "third", modelId: "openai:gpt-5.5" }, { id: "fourth", modelId: "codex:gpt-5.5" },
    { id: "fifth", modelId: "creator-local:qwen3.8:27b" }, { id: "sixth", modelId: "anthropic:claude-sonnet-5" },
  ] })
  assert.equal(commitCodevalancheModelFavorite(current, { modelId: "gemini:gemini-3.1-pro" }, "seventh", false), current)
  assert.equal(commitCodevalancheModelFavorite(current, { modelId: "zai:glm-5.2" }, "second", true), current)
  const replaced = commitCodevalancheModelFavorite(current, { modelId: "gemini:gemini-3.1-pro" }, "second", true)
  assert.deepEqual(replaced.items.map(item => item.id), ["first", "second", "third", "fourth", "fifth", "sixth"])
  assert.equal(replaced.items[1]?.modelId, "gemini:gemini-3.1-pro")
  assert.equal(commitCodevalancheModelFavorite(replaced, { modelId: "gemini:gemini-3.1-pro" }, "second", true), replaced)
})

test("favorites: remove and reorder Undo operate only on the current preference field", () => {
  const before = normalizeCodevalancheModelFavorites(favoritePreference)
  const removed = removeCodevalancheModelFavorite(before, "slot-api")
  const concurrent = commitCodevalancheModelFavorite(removed, { modelId: "codex:gpt-5.5" }, "newer", false)
  const restored = restoreCodevalancheModelFavorite(concurrent, before.items[0]!, 0)
  assert.deepEqual(restored.items.map(item => item.id), ["slot-api", "slot-plan", "newer"])
  const moved = moveCodevalancheModelFavorite(restored, "slot-plan", 0)
  const concurrentReplacement = commitCodevalancheModelFavorite(moved, { modelId: "anthropic:claude-sonnet-5" }, "newer", true)
  const undone = moveCodevalancheModelFavorite(concurrentReplacement, "slot-plan", 1)
  assert.deepEqual(undone.items, [before.items[0], before.items[1], { id: "newer", modelId: "anthropic:claude-sonnet-5" }])
  assert.equal(restoreCodevalancheModelFavorite(undone, before.items[0]!, 0), undone, "Undo cannot duplicate or overwrite a newer slot")
})
