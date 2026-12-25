import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifica } from './biblioteci.mjs'

const inventar = JSON.parse(readFileSync(new URL('./biblioteci.json', import.meta.url), 'utf8'))
const nativ = 'desktop/native/rust/Cargo.lock'
const desktop = 'desktop/src-tauri/Cargo.lock'
const mac = 'desktop/src-tauri-macos-staging/Cargo.lock'
const lacate = { cargo: [nativ, mac, desktop], npm: [] }

// Izolăm regula pentru dubluri. Chiar și o versiune revizuită pentru
// vulnerabilități trebuie refuzată în altă combinație sau în alt proiect.
function verificaNume(nume, grupuri, lista = inventar) {
  const versiuni = [...new Set(Object.values(grupuri).flat())].sort()
  const stare = {
    lacateCargo: lacate.cargo, lacateNpm: [], nefixate: [], faraSuma: [], surseStraine: [],
    dubluriNpm: {}, dubluriCargo: versiuni.length > 1 ? { [nume]: versiuni } : {},
    versiuniCargoPeLacat: Object.fromEntries(lacate.cargo.map(l => [l, { [nume]: grupuri[l] ?? [] }])),
    versiuni: { 'crates.io': versiuni.map(v => nume + '@' + v) },
  }
  const regula = lista.dubluriCargoRevizuite?.[nume]
  return verifica(stare, { ...lista, lacate, dubluriCargoRevizuite: regula ? { [nume]: regula } : {} }, { verificate: stare.versiuni })
}

const bitVec = { [nativ]: ['0.8.0', '0.9.1'], [desktop]: ['0.8.0', '0.9.1', '0.10.2'] }
test('bit-vec admite exact versiunile cerute de bit-set și yasna în fiecare lacăt', () => {
  assert.deepEqual(verificaNume('bit-vec', bitVec), [])
  assert.ok(verificaNume('bit-vec', { ...bitVec, [desktop]: [...bitVec[desktop], '0.11.0'] }).length)
  assert.ok(verificaNume('bit-vec', { ...bitVec, [desktop]: ['0.8.0', '0.9.1', '0.10.3'] }).length)
  assert.ok(verificaNume('bit-vec', { ...bitVec, [mac]: ['0.8.0'] }).length)
  assert.ok(verificaNume('bit-vec', { ...bitVec, [nativ]: bitVec[desktop] }).length)
})

// Din sursa 1.1.90 ambele proiecte folosesc aceeași versiune de pem și rcgen,
// iar excepția pentru diferența dintre proiecte a fost scoasă din inventar.
// Orice a doua versiune, în același proiect sau în altul, e refuzată din nou.
for (const [nume, a, b] of [['pem', '4.0.0', '4.0.1'], ['rcgen', '0.14.10', '0.14.12']]) {
  test(nume + ' are o singură versiune în toate proiectele', () => {
    assert.equal(inventar.dubluriCargoRevizuite?.[nume], undefined, nume)
    assert.deepEqual(verificaNume(nume, { [nativ]: [a], [desktop]: [a] }), [])
    assert.ok(verificaNume(nume, { [nativ]: [a], [desktop]: [b] }).length)
    assert.ok(verificaNume(nume, { [nativ]: [b], [desktop]: [a] }).length)
    assert.ok(verificaNume(nume, { [nativ]: [a, b], [desktop]: [a] }).length)
    assert.ok(verificaNume(nume, { [nativ]: [a], [desktop]: [a], [mac]: [b] }).length)
  })
}

test('o alocare retrasă nu permite revenirea versiunii vechi', () => {
  for (const nume of ['heck', 'libloading', 'proc-macro-crate', 'cfg-if', 'unicode-ident']) {
    assert.ok(verificaNume(nume, { [desktop]: ['1.0.0', '2.0.0'] }).length, nume)
  }
  assert.ok(verificaNume('toml_edit', { [nativ]: ['0.22.27'], [desktop]: ['0.19.15', '0.20.2', '0.25.13+spec-1.1.0'] }).length)
})

test('toate combinațiile revizuite refuză înlocuirea, mutarea sau adăugarea unei versiuni', () => {
  const revizuite = inventar.dubluriCargoRevizuite
  assert.ok(revizuite)
  for (const [nume, { peLacat }] of Object.entries(revizuite)) {
    assert.deepEqual(verificaNume(nume, peLacat), [], nume)
    assert.equal(inventar.dubluri.cargo[nume], undefined, nume)
    assert.equal(inventar.dubluriCargoIntreLacate.versiuni[nume], undefined, nume)
    for (const [lacat, grup] of Object.entries(peLacat)) {
      assert.ok(verificaNume(nume, { ...peLacat, [lacat]: [...grup, '99.0.0'] }).length, nume)
      assert.ok(verificaNume(nume, { ...peLacat, [lacat]: ['99.0.0', ...grup.slice(1)] }).length, nume)
      assert.ok(verificaNume(nume, { ...peLacat, [lacat]: grup.slice(1) }).length, nume)
    }
  }
})

test('o combinație nejustificată sau cu două reguli este refuzată', () => {
  const proba = structuredClone(inventar)
  const regula = proba.dubluriCargoRevizuite['bit-vec']
  regula.motiv = ' '
  assert.ok(verificaNume('bit-vec', bitVec, proba).length)
  regula.motiv = 'motiv de test'
  proba.dubluri.cargo['bit-vec'] = { motiv: 'regulă veche', versiuni: 3 }
  assert.ok(verificaNume('bit-vec', bitVec, proba).length)
})

test('verificările vechi blochează în continuare o dublură nouă și două versiuni moștenite în același proiect', () => {
  assert.ok(verificaNume('biblioteca-noua', { [nativ]: ['1.0.0', '2.0.0'] }).length)
  assert.ok(verificaNume('tokio', { [nativ]: ['1.53.3', '1.54.1'], [desktop]: ['1.54.1'] }).length)
})
