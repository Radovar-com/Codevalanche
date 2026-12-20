#!/usr/bin/env node
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const RADACINI = ['desktop/src-tauri/src/native_composition', 'desktop/src-tauri/src/fn7_host/ports.rs']
const sursa = cale => cale.endsWith('.rs')
  && !/(?:^|\/)(?:tests?|fixtures|test_support)\/|_(?:tests?|fixtures)\.rs$|\/(?:tests?|test_[^/]+)\.rs$/u.test(cale)

function derivariDefault(cod, limite, i) {
  const capat = limite.get(i + 1)
  if (cod[i + 1] !== '(' || capat === undefined) return 0
  if (cod[i] === 'derive') {
    return cod.slice(i + 2, capat).filter((token, offset) => token === 'Default'
      && [',', ')'].includes(cod[i + 3 + offset])).length
  }
  if (cod[i] !== 'cfg_attr' || cereTest(cod, limite, i + 2)) return 0
  let pozitie = i + 2
  while (pozitie < capat && cod[pozitie] !== ',') pozitie = (limite.get(pozitie) ?? pozitie) + 1
  let total = 0
  for (pozitie++; pozitie < capat; pozitie++) {
    total += derivariDefault(cod, limite, pozitie)
    if (cod[pozitie + 1] === '(') pozitie = limite.get(pozitie + 1) ?? pozitie
  }
  return total
}

function identitate(cod, i) {
  if (cod[i] === 'r' && cod[i + 1] === '#') return { nume: cod[i + 2], dupa: i + 3 }
  return { nume: cod[i], dupa: i + 1 }
}

function masoara(cale, text) {
  const normalizat = text.replaceAll('\r\n', '\n')
  const tokens = tokenuriRust(normalizat), cod = tokens.map(token => token.text)
  const { sfarsituri: limite } = delimitatoriRust(cod)
  const module = [], apeluri = []
  for (let i = 0; i < cod.length; i++) {
    if (i === module.at(-1)?.capat) module.pop()
    if (cod[i] === 'mod') {
      const { nume, dupa } = identitate(cod, i + 1)
      if (cod[dupa] === '{' && limite.has(dupa)) module.push({ nume, capat: limite.get(dupa) })
    }
    if (cod[i] === '#' && cod[i + 1] === '!' && cod[i + 2] === '['
      && cod[i + 3] === 'cfg' && cereTest(cod, limite, i + 5)) {
      i = (module.at(-1)?.capat ?? cod.length) - 1
      continue
    }
    if (cod[i] !== '#' || cod[i + 1] !== '[') continue

    const derivari = []
    let doarTest = false, dupa = i
    while (cod[dupa] === '#' && cod[dupa + 1] === '[' && limite.has(dupa + 1)) {
      const numeAtribut = dupa + 2
      if (cod[numeAtribut] === 'cfg' && cereTest(cod, limite, numeAtribut + 2)) doarTest = true
      const numar = derivariDefault(cod, limite, numeAtribut)
      if (numar) derivari.push({ index: dupa, numar })
      dupa = limite.get(dupa + 1) + 1
    }
    if (dupa === i) continue
    i = dupa - 1
    if (doarTest) {
      i = sfarsitTest(cod, limite, dupa)
      continue
    }
    if (cod[dupa] === 'pub') dupa = cod[dupa + 1] === '(' ? (limite.get(dupa + 1) ?? dupa) + 1 : dupa + 1
    if (cod[dupa] !== 'struct' || !derivari.length) continue
    const nume = [...module.map(m => m.nume), identitate(cod, dupa + 1).nume].join('::')
    for (const { index, numar } of derivari) {
      const rand = normalizat.slice(0, tokens[index].inceput).split('\n').length
      for (let d = 0; d < numar; d++) apeluri.push({ cale, rand, nume, cheie: `${cale}|${nume}` })
    }
  }
  return apeluri
}

ruleazaGardApeluri(import.meta.url, {
  lista: 'scripts/disciplina/garduri/default-compunere.json',
  cuvant: 'Default', radacini: RADACINI, sursa, masoara,
  titlu: 'Default în compoziție', unitate: 'derivări', subiect: 'structurilor de compoziție',
  mesajNou: ({ cale, rand, nume }) => `derivare Default nouă în ${cale}:${rand} (${nume}). Leagă porturile explicit.`,
  mesajScade: 'scade lista structurilor care nu mai derivă Default cu default-compunere.mjs --scrie.',
})
