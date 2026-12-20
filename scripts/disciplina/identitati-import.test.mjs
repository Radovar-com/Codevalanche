import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { faraIdentitatiImport } from './identitati-import.mjs'
import { citesteLegi } from './legi.mjs'

const regula = citesteLegi().find(l => l.id === 'fara-nume-de-alte-produse').plafon
const interzis = (cale, text) => new RegExp(regula.model, 'u').test(faraIdentitatiImport(cale, text))
const folder = 'desktop/native/rust/codevalanche-conversations/src/imports/'
for (const cale of [folder + 'apps.rs', folder + 'IMPORT-APPS.md', 'tests/chat/fn4-import-http.rs',
  'app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts']) {
  test(cale, () => {
    const text = readFileSync(new URL('../../' + cale, import.meta.url), 'utf8')
    assert.equal(regula.maxim, 0)
    assert.equal(interzis(cale, text), false)
    assert.equal(interzis('other.rs', text), true)
    assert.equal(interzis(cale, text.replace('T3 Code', 'T3 Code Plus')), true)
    assert.equal(interzis(cale, text.replace(/^(.*T3 Code.*)$/mu, '$1 // Synara')), true)
    assert.equal(interzis(cale, text + '\n// t3code'), true)
  })
}
