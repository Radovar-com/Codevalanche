import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { loadCodevalancheDesktopSettings } from '../../lib/desktop/codevalancheDesktopSettingsLoader.ts'
import { createDefaultCodevalancheDesktopSettings, exportCodevalancheDesktopSettingsForBackup } from '../../lib/desktop/codevalancheDesktopSettings.ts'
const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.resolve('scratchpad/profile'), CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: path.resolve('scratchpad/resources') }
const missing = () => Object.assign(new Error('missing'), {code: 'ENOENT'})
for (const [lcid, locale] of [['1033', 'en'], ['1048', 'ro'], ['1025', 'ar'], ['2052','zh-Hans'],['1028','zh-Hant'],['1046','pt-BR']]) {
  test(`first launch inherits installer language ${locale}`, async () => {
    const loaded = await loadCodevalancheDesktopSettings({ env, readText: async file => {
      if (file === path.join(env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH, 'installer-language.txt')) return lcid
      throw missing()
    } })
    assert.equal(loaded.settings.localization?.uiLocale, locale)
    assert.equal(loaded.state, 'missing_file')
  })
}
for (const uiLocale of ['fr', 'system'] as const) {
  test(`saved preference ${uiLocale} wins without reading installer metadata`, async () => {
    let reads = 0
    const settings = createDefaultCodevalancheDesktopSettings()
    const loaded = await loadCodevalancheDesktopSettings({ env, readText: async () => {
      reads++
      return exportCodevalancheDesktopSettingsForBackup({...settings, localization: {...settings.localization!, uiLocale}})
    } })
    assert.equal(loaded.settings.localization?.uiLocale, uiLocale)
    assert.equal(reads, 1)
  })
}
test('absent, malformed, or unsupported installer metadata preserves system default', async () => {
  for (const metadata of [null, '', '9999', '1048junk', 'ar', ' '.repeat(10000)]) {
    const loaded = await loadCodevalancheDesktopSettings({ env, readText: async file => {
      if (metadata !== null && file.endsWith('installer-language.txt')) return metadata
      throw missing()
    } })
    assert.equal(loaded.settings.localization?.uiLocale, 'system')
  }
})

test('a legacy settings file without any language preference inherits installer language', async () => {
  const settings = {...createDefaultCodevalancheDesktopSettings()} as Record<string,unknown>
  delete settings.localization
  const loaded=await loadCodevalancheDesktopSettings({env,readText:async file=>file.endsWith('installer-language.txt')?'1048':JSON.stringify(settings)})
  assert.equal(loaded.settings.localization?.uiLocale,'ro')
})
