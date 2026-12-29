import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import nextConfig from '../../desktop/studio-static/next.config.mjs'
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

test('the export writes each text key once and gives back every text, in order', () => {
  const root = path.resolve(import.meta.dirname, '../../lib/localization/texts')
  const { module } = nextConfig.webpack({ module: { rules: [] }, resolve: { alias: {} } }, { isServer: false })
  const sizes = { file: 0, packed: 0 }
  const languages = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  assert.ok(languages.includes('en') && languages.includes('ro'))
  for (const language of languages) for (const part of ['app', 'projects', 'settings', 'studio']) {
    const file = path.join(root, language, `${part}.json`)
    const rule = module.rules.find(candidate => candidate.test.test(file))
    assert.ok(rule, `${language}/${part}.json reaches the window with its keys written in full`)
    const texts = JSON.parse(readFileSync(file, 'utf8'))
    const packed = createRequire(import.meta.url)(rule.loader)(readFileSync(file, 'utf8'))
    const read = vm.runInNewContext(`${packed.replace('export default ', 'JSON.stringify(')})`)
    assert.ok(read === JSON.stringify(texts), `${language}/${part}.json lost a text or its order`)
    if (language === 'en') { sizes.file += JSON.stringify(texts).length; sizes.packed += packed.length }
  }
  assert.ok(sizes.packed < sizes.file * 0.75, `${sizes.packed} of ${sizes.file}`)
})
