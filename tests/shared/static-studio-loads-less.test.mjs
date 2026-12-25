import assert from 'node:assert/strict'
import { test } from 'node:test'
import { staticStudioModules } from '../_helpers/staticStudioModules.mjs'

const matching = (modules, pattern) => [...modules.keys()].filter(file => pattern.test(file))

const studio = () => staticStudioModules(['layout.tsx', 'studio/layout.tsx', 'studio/page.tsx'])

test('opening the Studio does not load every settings sentence', async () => {
  // These two are separate files, but every start of the Studio asks for them.
  const parts = '../../../app/studio'
  const modules = new Map([...await studio(), ...await staticStudioModules([
    `${parts}/_components/CodevalancheStudioPinnedActivitySummary.tsx`, `${parts}/settings/_components/CodevalancheDesktopWhatsNewGate.tsx`])])
  for (const file of [/CodevalancheRemotePcList/, /PinnedActivitySummary/, /WhatsNewGate/]) assert.ok(matching(modules, file).length, `${file} still names settings keys at the start`)
  assert.deepEqual(matching(modules, /codevalancheSettingsLocaleKeys|\/settingsLocaleKeys\//), [])
})

test('opening the Studio does not load the languages of the schema library', async () => {
  assert.deepEqual(matching(await studio(), /zod\/v4\/locales\/(?!en\.js|index\.js)/), [])
})
