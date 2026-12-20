#!/usr/bin/env node
// Un singur drum: o mutare nu e gata până nu dispare drumul vechi.
//
//   node scripts/disciplina/drum-vechi.mjs <dosar cu profiluri de probă | main.log> [...] [--json]
//
// Ce citește: jurnalele `main.log` ale aplicației instalate, rămase după probe. Nu pornește nimic.
// Ce numără, pe fiecare pornire a aplicației găsită în jurnale:
//   - cereri trimise pe drumul vechi (`native_route_relayed`: o rută mutată în Rust a căzut pe Node);
//   - porniri cu motorul vechi activ (`"nodeBackend":true`);
//   - piese mutate rămase fără proprietar la pornire (`"missing":[…]`, `"relayed":[…]` nevide).
// Oricare dintre ele mai mare ca zero oprește (ieșire 1): aplicația a mers pe două drumuri.
// Fără niciun jurnal găsit oprește și ea: necitit nu înseamnă curat.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cifrele dintr-un singur jurnal. */
export function numara(text) {
  const liste = cheie => [...text.matchAll(new RegExp(`"${cheie}":\\[([^\\]]*)\\]`, 'g'))].filter(m => m[1].trim()).length
  return {
    porniri: (text.match(/boot\.main\.start/g) ?? []).length,
    peDrumulVechi: (text.match(/native_route_relayed/g) ?? []).length,
    motorVechi: (text.match(/"nodeBackend":true/g) ?? []).length,
    faraProprietar: liste('missing') + liste('relayed'),
  }
}

export function aduna(cifre) {
  const total = { jurnale: cifre.length, porniri: 0, peDrumulVechi: 0, motorVechi: 0, faraProprietar: 0 }
  for (const c of cifre) for (const k of ['porniri', 'peDrumulVechi', 'motorVechi', 'faraProprietar']) total[k] += c[k]
  return { ...total, ok: cifre.length > 0 && total.peDrumulVechi === 0 && total.motorVechi === 0 && total.faraProprietar === 0 }
}

function jurnale(cale, adancime = 0) {
  const s = statSync(cale, { throwIfNoEntry: false })
  if (!s) return []
  if (s.isFile()) return path.basename(cale) === 'main.log' ? [cale] : []
  if (adancime > 6) return []
  return readdirSync(cale, { withFileTypes: true })
    // Profilul browserului și copiile agenților nu țin jurnalul aplicației; sunt mari și se sar.
    .filter(e => !['webview2', 'acp-auto', 'acp-homes', 'node_modules'].includes(e.name))
    .flatMap(e => jurnale(path.join(cale, e.name), adancime + 1))
}

function main(argv) {
  const cai = argv.filter(a => !a.startsWith('--'))
  if (!cai.length) { console.error('Folosire: drum-vechi.mjs <dosar cu profiluri de probă | main.log> [...] [--json]'); return 2 }
  const fisiere = cai.flatMap(c => jurnale(path.resolve(c)))
  const total = aduna(fisiere.map(f => numara(readFileSync(f, 'utf8'))))
  if (argv.includes('--json')) console.log(JSON.stringify(total, null, 1))
  else {
    if (!fisiere.length) console.error('OPRIT: niciun main.log găsit; necitit nu înseamnă curat.')
    if (total.peDrumulVechi) console.error(`OPRIT: ${total.peDrumulVechi} cereri au mers pe drumul vechi (native_route_relayed).`)
    if (total.motorVechi) console.error(`OPRIT: ${total.motorVechi} porniri cu motorul vechi activ.`)
    if (total.faraProprietar) console.error(`OPRIT: ${total.faraProprietar} porniri cu piese mutate rămase fără proprietar.`)
    console.log(`Un singur drum: ${total.jurnale} jurnale, ${total.porniri} porniri; pe drumul vechi ${total.peDrumulVechi}, motor vechi ${total.motorVechi}, fără proprietar ${total.faraProprietar}.`)
  }
  return total.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
