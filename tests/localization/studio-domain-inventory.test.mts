import assert from "node:assert/strict"
import test from "node:test"
import {
  CODEVALANCHE_STUDIO_LOCALE_KEYS as studio,
  CODEVALANCHE_STUDIO_LOCALE_KEY_DEFINITIONS as definitions,
} from "../../lib/localization/codevalancheStudioLocaleKeys.ts"
import {
  CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS as coordinator,
  CODEVALANCHE_STUDIO_COORDINATOR_PLURAL_KEYS as plurals,
} from "../../lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts"

test("Studio retains Coordinator order and plural metadata across domain boundaries", () => {
  const keys: readonly string[] = studio
  const start = keys.indexOf(coordinator[0])
  assert.ok(start >= 0)
  assert.deepEqual(keys.slice(start, start + coordinator.length), coordinator)
  assert.deepEqual(definitions.map(entry => entry.key), studio)
  for (const key of plurals) {
    const matches = definitions.filter(entry => entry.key === key)
    assert.equal(matches.length, 1, key)
    assert.equal(matches[0]!.plural, true, key)
  }
})

test("retired voice notifications cannot return through a domain import", () => {
  assert.equal(studio.some(key => key.includes("voiceMode.ui.stopped")), false)
})
