import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { CODEVALANCHE_UI_LOCALE_TAGS } from '../../lib/localization/codevalancheLocaleCatalog.ts'

const root = new URL('../../', import.meta.url)
// Setup speaks these languages and English to everybody else; the app itself speaks all of its own. None of these may
// leave the installer, and each must still be a language of the app.
const INSTALLER_LOCALES = ['ar', 'de', 'en', 'es', 'fr', 'hi', 'id', 'it', 'ja', 'ko', 'pt-BR', 'ro', 'ru', 'tr', 'vi', 'zh-Hans', 'zh-Hant'] as const
test('installer offers all 17 languages the installer builder supports, without a selector', () => {
  for (const tag of INSTALLER_LOCALES) assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.includes(tag), tag)
  const config = JSON.parse(fs.readFileSync(new URL('desktop/src-tauri/tauri.conf.json', root), 'utf8'))
  assert.equal(config.bundle.windows.nsis.languages.length, INSTALLER_LOCALES.length)
  assert.equal(config.bundle.windows.nsis.displayLanguageSelector, false)
})
test('every installer message has 17 translations and no new literal can bypass the check', async () => {
  const catalogPath = new URL('desktop/src-tauri/installer-locales.json', root)
  assert.ok(fs.existsSync(catalogPath), 'installer translation catalog is missing')
  const { validateInstallerLocalization, renderInstallerLangStrings } = await import('../../scripts/codevalanche-installer-localization.mjs')
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
  const sources = ['installer-ui.nsh', 'installer-hooks.nsh', 'installer-template.nsi'].map(name => fs.readFileSync(new URL(`desktop/src-tauri/${name}`, root), 'utf8'))
  assert.deepEqual(catalog.languages.map((l: { tag: string }) => l.tag).sort(), [...INSTALLER_LOCALES].sort())
  assert.deepEqual(validateInstallerLocalization(catalog, sources), [])
  const bad = structuredClone(catalog)
  delete bad.messages.CV_TXT_BTN_INSTALL.ro
  assert.ok(validateInstallerLocalization(bad, sources).some((e: string) => /CV_TXT_BTN_INSTALL.*ro/.test(e)))
  assert.ok(validateInstallerLocalization(catalog, [...sources, 'DetailPrint "A newly added untranslated message"']).length)
  assert.ok(validateInstallerLocalization(catalog, [...sources, 'MessageBox MB_OK "A new error"']).length)
  assert.ok(validateInstallerLocalization(catalog, [...sources, '!insertmacro CV_STATIC $HWNDPARENT 0 0 20 20 0 "New label" "" "" "" $0']).length)
  assert.ok(validateInstallerLocalization(catalog, [...sources, 'StrCpy $CvArgNext "Continue"']).length)
  assert.ok(validateInstallerLocalization(catalog, [...sources, 'Push "$(CV_NEW_UNTRANSLATED_KEY)"']).length)
  assert.match(renderInstallerLangStrings(catalog), /LangString CV_TXT_BTN_INSTALL \$\{LANG_ARABIC\} "تثبيت"/u)
  const check = spawnSync(process.execPath, ['scripts/codevalanche-installer-localization.mjs', '--check'], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr || check.stdout)
})

test('preview can render the real NSIS sources for en, ro, ar on a non-Windows host', async t => {
  const os = await import('node:os')
  const path = await import('node:path')
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-languages-'))
  t.after(() => fs.rmSync(out, {recursive:true, force:true}))
  for (const [locale, lcid] of [['en',1033],['ro',1048],['ar',1025]]) {
    const run = spawnSync(process.execPath, ['scripts/build-codevalanche-installer-preview.mjs','--render-only','--locale',locale,'--out',path.join(out,locale)],{encoding:'utf8'})
    assert.equal(run.status, 0, run.stderr)
    const rendered = fs.readFileSync(path.join(out,locale,'stage','installer.nsi'),'utf8')
    assert.match(rendered, new RegExp(`StrCpy \\$LANGUAGE ${lcid}`))
    assert.match(rendered, /LangString CV_TXT_BTN_INSTALL \$\{LANG_ROMANIAN\} "Instalează"/u)
    assert.match(rendered, /LangString CV_TXT_BTN_INSTALL \$\{LANG_ARABIC\} "تثبيت"/u)
    assert.doesNotMatch(rendered, /\{\{/u)
    const keys=(text:string)=>[...text.matchAll(/^LangString (\w+)/gm)].map(m=>m[1]).sort()
    const english=keys(fs.readFileSync(path.join(out,locale,'stage','English.nsh'),'utf8'))
    const catalog=JSON.parse(fs.readFileSync(new URL('desktop/src-tauri/installer-locales.json',root),'utf8'))
    for(const language of catalog.languages) assert.deepEqual(keys(fs.readFileSync(path.join(out,locale,'stage',`${language.nsis}.nsh`),'utf8')),english,language.tag)
  }
})

test('custom dialogs in installer includes cannot remain untranslated', async () => {
  const { installerCatalog, validateInstallerLocalization } = await import('../../scripts/codevalanche-installer-localization.mjs')
  const sources = ['installer-process-authority.nsh','installer-rollback.nsh','installer-rollback-restore.nsh'].map(name=>fs.readFileSync(new URL(`desktop/src-tauri/${name}`,root),'utf8'))
  assert.deepEqual(validateInstallerLocalization(installerCatalog,sources),[])
})

test('preview extracts every Tauri key even when the linker glues the first LangString to another string', async () => {
  const {extractLangStrings}=await import('../../scripts/build-codevalanche-installer-preview.mjs')
  const bytes=fs.readFileSync((await import('../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs')).TAURI_NSIS_CLI_BINARY)
  const english=extractLangStrings(bytes,'ENGLISH')
  const vietnamese=extractLangStrings(bytes,'VIETNAMESE')
  const keys=(text:string)=>[...text.matchAll(/LangString (\w+)/g)].map(m=>m[1]).sort()
  assert.deepEqual(keys(vietnamese),keys(english))
})
