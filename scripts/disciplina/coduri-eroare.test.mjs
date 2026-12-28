import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { FISIER_AGENT, problemeAgent } from './coduri-eroare.mjs'

const lista = () => JSON.parse(readFileSync(FISIER_AGENT, 'utf8'))
/** Fișierele numite în listă, fiecare cu codul lui. */
const rust = () => Object.entries(lista().coduri).flatMap(([cod, { fisiere }]) => fisiere.map(cale => [cale, `fn a() { b("${cod}") }`]))

test('lista are exact cele două coduri, fiecare cu motiv și la locul lui', () => {
  assert.deepEqual(Object.keys(lista().coduri), ['preview_tool_failed', 'wake_tool_unavailable'])
  assert.deepEqual(problemeAgent(lista(), rust(), new Set()), [])
})

test('un al treilea cod sau unul fără motiv oprește', () => {
  const inca = lista()
  inca.coduri.alt_cod = { motiv: 'Un motiv.', fisiere: ['desktop/a.rs'] }
  assert.match(problemeAgent(inca, rust(), new Set()).join(), /alt_cod nu are voie/)
  const fara = lista()
  fara.coduri.preview_tool_failed.motiv = ' '
  assert.match(problemeAgent(fara, rust(), new Set()).join(), /preview_tool_failed nu are motiv/)
  assert.equal(problemeAgent(null, rust(), new Set()).length, 2)
})

test('un cod de pe listă care ajunge la om oprește', () => {
  assert.match(problemeAgent(lista(), rust(), new Set(['wake_tool_unavailable'])).join(), /a ajuns în interfață/)
  const altundeva = [...rust(), ['desktop/src-tauri/src/commands/x.rs', 'return Err("preview_tool_failed".into())']]
  assert.match(problemeAgent(lista(), altundeva, new Set()).join(), /apare și în desktop\/src-tauri\/src\/commands\/x\.rs/)
})

test('un fișier numit degeaba trebuie scos', () => {
  assert.match(problemeAgent(lista(), rust().slice(1), new Set()).join(), /nu mai apare în/)
})
