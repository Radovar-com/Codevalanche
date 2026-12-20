import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createDefaultCodevalancheDesktopSettings } from '../../lib/desktop/codevalancheDesktopSettings.ts'

test('profilul congelat folosește valorile implicite oficiale, fără preferințe personale', () => {
  const frozen = JSON.parse(readFileSync(new URL('../date/settings.json', import.meta.url), 'utf8'))
  assert.deepEqual(frozen, createDefaultCodevalancheDesktopSettings())
  assert.deepEqual(frozen.modelFavorites.items, [])
})
