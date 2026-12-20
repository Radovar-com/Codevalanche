#!/usr/bin/env node
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const MESAJE = 'desktop/native/rust/codevalanche-conversations/src/messages/'
const ACTUALIZARE = 'desktop/src-tauri/src/commands/authorities/'
const LISTA = 'scripts/disciplina/garduri/serde-disc.json'
const STRICT = 'deny_unknown_fields'

// Whole-file entries own on-disk formats. Mixed files name only their disk records.
const proprietariDisc = new Map([
  [MESAJE + 'journal.rs', null], // HEAD, commits, pages and index records.
  [MESAJE + 'checkpoint.rs', null], // Durable checkpoint manifests and segments.
  [MESAJE + 'mod.rs', new Set(['Message'])], // The message row stored by the journal.
  ['desktop/domains/settings/src/store.rs', null], // The lossless settings.json reader and writer.
  [ACTUALIZARE + 'update_boot_health.rs', null], // BootHealth marker and BootFailure journal.
  [ACTUALIZARE + 'update_migration_provenance.rs', null], // Pre-migration backup receipts.
  [ACTUALIZARE + 'install_rollback_recovery.rs', new Set(['Journal'])], // LastInstall is a UI projection.
  [ACTUALIZARE + 'update_receipts.rs', new Set(['AuditEntry'])], // Entry written to update-audit.jsonl.
])

const sursa = cale => proprietariDisc.has(cale)
const indiceNume = (cod, i) => cod[i] === 'r' && cod[i + 1] === '#' ? i + 2 : i

function argumente(cod, delimitatori, deschis) {
  const capat = delimitatori.get(deschis)
  if (cod[deschis] !== '(' || capat === undefined) return []
  const inceputuri = []
  for (let i = deschis + 1; i < capat; i++) {
    inceputuri.push(i)
    while (i < capat && cod[i] !== ',') i = (delimitatori.get(i) ?? i) + 1
  }
  return inceputuri
}

function strictInProdus(cod, delimitatori, atribut) {
  const argumenteAtribut = argumente(cod, delimitatori, atribut + 1)
  if (cod[atribut] === 'serde') return argumenteAtribut.some(i => cod[indiceNume(cod, i)] === STRICT)
  if (cod[atribut] !== 'cfg_attr' || cereTest(cod, delimitatori, atribut + 2)) return false
  return argumenteAtribut.slice(1).some(i => strictInProdus(cod, delimitatori, i))
}

export function masoaraSerdeDisc(cale, text) {
  if (!sursa(cale) || !text.includes(STRICT)) return []
  const tokens = tokenuriRust(text), cod = tokens.map(token => token.text)
  const { sfarsituri } = delimitatoriRust(cod)
  const numePermise = proprietariDisc.get(cale)
  const domenii = [], gasite = []
  const doarTest = i => cod[i] === 'cfg' && cod[i + 1] === '(' && cereTest(cod, sfarsituri, i + 2)
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '{') domenii.push(sfarsituri.get(i))
    if (cod[i] === '}') domenii.pop()
    if (cod[i] !== '#') continue
    if (cod[i + 1] === '!' && cod[i + 2] === '[' && sfarsituri.has(i + 2)) {
      if (doarTest(i + 3)) {
        if (!domenii.length) break
        i = domenii.at(-1) - 1
      } else i = sfarsituri.get(i + 2)
      continue
    }
    let urmator = i, strict = false, test = false
    while (cod[urmator] === '#' && cod[urmator + 1] === '[' && sfarsituri.has(urmator + 1)) {
      const atribut = urmator + 2
      strict ||= strictInProdus(cod, sfarsituri, atribut)
      test ||= doarTest(atribut)
      urmator = sfarsituri.get(urmator + 1) + 1
    }
    if (urmator === i) continue
    i = test ? sfarsitTest(cod, sfarsituri, urmator) : urmator - 1
    if (!strict || test) continue
    let declaratie = urmator
    if (cod[declaratie] === 'pub') declaratie = (sfarsituri.get(declaratie + 1) ?? declaratie) + 1
    const fel = cod[declaratie], nume = cod[indiceNume(cod, declaratie + 1)]
    if ((fel !== 'struct' && fel !== 'enum') || !nume || (numePermise && !numePermise.has(nume))) continue
    const rand = text.slice(0, tokens[declaratie].inceput).split('\n').length
    gasite.push({ cale, rand, nume, cheie: [cale, fel, nume].join('|') })
  }
  return gasite
}

ruleazaGardApeluri(import.meta.url, {
  lista: LISTA, schema: 'codevalanche.disciplina-serde-disc@1', cuvant: STRICT, radacini: ['desktop'], sursa, masoara: masoaraSerdeDisc,
  titlu: 'Tipuri serde de disc', subiect: 'tipurilor serde de disc',
  mesajNou: ({ cale, rand, nume }) => `tip de disc nou cu deny_unknown_fields în ${cale}:${rand} (${nume}).`,
  mesajScade: 'scade lista pentru tipurile de disc devenite tolerante cu serde-disc.mjs --scrie.',
})
