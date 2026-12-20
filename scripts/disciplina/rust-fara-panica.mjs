#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { capatDeclaratie, cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const LISTA = 'scripts/disciplina/garduri/rust-fara-panica.json'
const SCHEMA = 'codevalanche.disciplina-rust-fara-panica@1'
// Test code, not product: test folders, `*_tests/` folders whose files a `#[cfg(test)]` module includes,
// and the harness crates the other censuses already leave out (fake-engine, argv-echo, harness-probe).
const FISIER_DE_TEST = /(?:^|\/)(?:tests?|__tests__|benches|examples|fixtures?|[^/]+_tests|fake-engine|argv-echo|harness-probe)\/|(?:^|[/_])tests?\.rs$/u
const sursa = cale => /^desktop\/.*\.rs$/u.test(cale)
  && !FISIER_DE_TEST.test(cale) && !/(?:^|\/)(?:vendor|target)\//u.test(cale)
const corpuriNumite = new Set(['fn', 'mod', 'impl', 'trait'])
const limiteExpresie = new Set([';', ',', '=', '=>', '{', '[', '(', 'return', 'break', '+', '-', '*', '/', '&&', '||'])
const METODE = new Set(['unwrap', 'expect'])
const MACROURI = new Set(['panic', 'todo'])

function indiceTip(cod, separator) {
  let i = separator - 1
  if (cod[i] === '>') {
    let nivel = 0
    for (; i >= 0; i--) {
      if (cod[i] === '>') nivel++
      else if (cod[i] === '<' && --nivel === 0) break
    }
    i -= cod[i - 1] === '::' ? 2 : 1
  }
  return i
}

// Detect direct spellings and bind their arguments and receiver to the legacy allowance.
// Type aliases, trait resolution and macro expansion still require a compiler lint.
function segmentApel(cod, inceputuri, sfarsituri, i) {
  const nume = cod[i]
  const simbol = cod[i - 1] === '#' && cod[i - 2] === 'r' ? i - 2 : i
  if (MACROURI.has(nume) && cod[i + 1] === '!' && sfarsituri.has(i + 2)) {
    return cod.slice(simbol, sfarsituri.get(i + 2) + 1)
  }
  if (!METODE.has(nume)) return null
  const separator = simbol - 1
  if (cod[separator] === '::') {
    const tip = indiceTip(cod, separator)
    return ['Option', 'Result'].includes(cod[tip]) ? cod.slice(tip, (sfarsituri.get(i + 1) ?? i) + 1) : null
  }
  if (cod[separator] !== '.' || cod[i + 1] !== '(' || !sfarsituri.has(i + 1)) return null
  let start = separator
  for (let j = separator - 1; j >= 0; j--) {
    if (limiteExpresie.has(cod[j])) break
    j = inceputuri.get(j) ?? j
    start = j
  }
  return cod.slice(start, sfarsituri.get(i + 1) + 1)
}

export function masoaraPaniciRust(cale, text) {
  if (!sursa(cale) || !/\b(?:unwrap|expect|panic|todo)\b/u.test(text)) return []
  const normalizat = text.replaceAll('\r\n', '\n')
  const tokens = tokenuriRust(normalizat), cod = tokens.map(token => token.text)
  const { sfarsituri, inceputuri } = delimitatoriRust(cod)
  const numeCorp = new Map(), domenii = [], gasite = []
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#') {
      const intern = cod[i + 1] === '!'
      const inceput = i + (intern ? 2 : 1), sfarsit = sfarsituri.get(inceput)
      if (cod[inceput] !== '[' || sfarsit === undefined) continue
      const textAtribut = cod.slice(inceput + 1, sfarsit).join('')
      const doarTest = (cod[inceput + 1] === 'cfg' && cod[inceput + 2] === '(' && cereTest(cod, sfarsituri, inceput + 3))
        || /^(?:test|tokio::test(?:\(.*\))?)$/u.test(textAtribut)
      if (doarTest && intern && !domenii.length) break
      i = doarTest ? (intern ? domenii.at(-1).capat - 1 : sfarsitTest(cod, sfarsituri, sfarsit + 1)) : sfarsit
      continue
    }
    if (corpuriNumite.has(cod[i]) && (cod[i] === 'impl' || /^[A-Za-z_]\w*$/u.test(cod[i + 1] ?? ''))) {
      const corp = capatDeclaratie(cod, sfarsituri, i + 1, true)
      if (cod[corp] === '{' && !numeCorp.has(corp)) {
        const nume = cod[i] === 'impl' ? cod.slice(i + 1, corp).join(' ') : cod[i + 1]
        numeCorp.set(corp, cod[i] + ' ' + nume)
      }
    }
    if (cod[i] === '{') domenii.push({ proprietar: numeCorp.get(i), capat: sfarsituri.get(i) })
    if (cod[i] === '}') domenii.pop()
    const segment = segmentApel(cod, inceputuri, sfarsituri, i)
    if (!segment) continue
    const proprietar = domenii.map(cadru => cadru.proprietar).filter(Boolean)
    const id = createHash('sha256').update(JSON.stringify([proprietar, segment])).digest('hex').slice(0, 20)
    const rand = normalizat.slice(0, tokens[i].inceput).split('\n').length
    gasite.push({ cale, rand, metoda: cod[i], cheie: [cale, cod[i], id].join('|') })
  }
  return gasite
}

ruleazaGardApeluri(import.meta.url, {
  lista: LISTA, schema: SCHEMA, cuvinte: [...METODE, ...MACROURI], radacini: ['desktop'], sursa, masoara: masoaraPaniciRust,
  titlu: 'Apeluri Rust urmărite', subiect: 'apelului Rust',
  mesajNou: ({ cale, rand, metoda }) => `${metoda} nou în Rust de produs la ${cale}:${rand}.`,
  mesajScade: 'scade lista pentru apelurile Rust eliminate cu rust-fara-panica.mjs --scrie.',
})
