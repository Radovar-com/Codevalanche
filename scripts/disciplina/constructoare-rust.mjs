#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'
import { masoaraConstructoriRust } from './porniri-shell.mjs'

function masoara(cale, text) {
  return masoaraConstructoriRust(cale, text).map(({ rand, functie, tip, argumente }) => {
    const hash = createHash('sha256').update(JSON.stringify([tip, argumente])).digest('hex').slice(0, 20)
    return { cale, rand, functie, cheie: [cale, functie, hash].join('|') }
  })
}

ruleazaGardApeluri(import.meta.url, {
  lista: 'scripts/disciplina/garduri/constructoare-rust.json',
  cuvant: 'Command', radacini: ['desktop'], sursa: cale => cale.endsWith('.rs'), masoara,
  titlu: 'Constructori Rust', subiect: 'constructorilor Rust',
  mesajNou: ({ cale, rand, functie }) => `constructor Command nou în ${cale}:${rand} (${functie}). Folosește lansatorul platformei.`,
  mesajScade: 'scade lista pentru constructorii eliminați cu constructoare-rust.mjs --scrie.',
})
