#!/usr/bin/env node
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const REGISTRU = 'desktop/src-tauri/src/native_route_extensions.rs'
const WORKSPACE = 'desktop/src-tauri/src/fn6_native_routes.rs'

function elemente(cod, limite, start) {
  const rezultat = []
  const capat = limite.get(start)
  for (let i = start + 1; i < capat;) {
    const inceput = i
    while (i < capat && cod[i] !== ',') i = (limite.get(i) ?? i) + 1
    if (i > inceput) rezultat.push({ inceput, valori: cod.slice(inceput, i) })
    i++
  }
  return rezultat
}

export function masoaraInscrieri(cale, text) {
  const tokens = tokenuriRust(text), cod = tokens.map(token => token.text)
  const { sfarsituri: limite } = delimitatoriRust(cod)
  const inscrieri = []

  function retine(i, fel, nume, valori) {
    const rand = text.slice(0, tokens[i].inceput).split('\n').length
    inscrieri.push({ cale, rand, nume, cheie: [cale, fel, ...valori].join('|') })
  }

  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#' && cod[i + 1] === '[' && cod[i + 2] === 'cfg' && cereTest(cod, limite, i + 4)) {
      i = sfarsitTest(cod, limite, limite.get(i + 1) + 1)
    } else if (cale === REGISTRU && cod[i] === 'Registration' && cod[i + 1] === '{') {
      const campuri = new Map(elemente(cod, limite, i + 1)
        .map(({ valori }) => [valori[0], valori[1] === ':' ? valori.slice(2).join('') : valori[0]]))
      const valori = ['name', 'flag', 'build'].map(camp => campuri.get(camp))
      const [nume, flag, build] = valori
      // The join copies already registered rows into a const array, using an empty placeholder.
      if (nume === '""' && flag === '""' && build === 'unused') continue
      if (nume === 'source.name' && flag === 'source.flag' && build === 'source.build') continue
      retine(i, 'Registration', nume, valori)
    } else if (cale === REGISTRU && cod[i] === 'const' && cod[i + 1] === 'PARTS') {
      const egal = cod.indexOf('=', i + 2)
      if (cod[egal + 1] !== '&' || cod[egal + 2] !== '[') continue
      for (const { inceput, valori } of elemente(cod, limite, egal + 2)) {
        const grup = valori.join('')
        retine(inceput, 'PARTS', grup, [grup])
      }
    } else if (cale === WORKSPACE && cod[i] === 'registrations' && cod[i + 1] === '!' && cod[i + 2] === '(') {
      for (const { inceput } of elemente(cod, limite, i + 2)) {
        if (cod[inceput] !== '(') continue
        const valori = elemente(cod, limite, inceput).map(({ valori }) => valori.join(''))
        retine(inceput, 'FN6', valori[0], valori)
      }
    }
  }
  return inscrieri
}

ruleazaGardApeluri(import.meta.url, {
  lista: 'scripts/disciplina/garduri/relay-node.json',
  cuvinte: ['Registration', 'registrations'],
  radacini: [REGISTRU, WORKSPACE], sursa: () => true, masoara: masoaraInscrieri,
  titlu: 'Relay implicit la Node', unitate: 'înscrieri', subiect: 'rutelor cu relay implicit',
  mesajNou: ({ cale, rand, nume }) => `înscriere nouă cu relay implicit în ${cale}:${rand} (${nume}).`,
  mesajScade: 'scade lista înscrierilor scoase cu relay-node.mjs --scrie.',
})
