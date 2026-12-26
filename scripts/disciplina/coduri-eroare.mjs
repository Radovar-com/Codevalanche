#!/usr/bin/env node
// Catalogul de erori între Rust și interfață: fiecare cod de eroare pe care îl trimite Rust
// trebuie să fie cunoscut de interfață, ca să poată alege o propoziție în limba omului.
//
//   node scripts/disciplina/coduri-eroare.mjs [--rev <commit>] [--scrie-lista] [--json]
//
// De ce există: Rust răspunde cu un cod și, de obicei, cu o propoziție în engleză. Dacă interfața
// nu cunoaște codul, omul vede fie propoziția englezească, fie o propoziție generală, fie codul
// însuși. Până la 27 nov 2026 nimic nu număra câte coduri sunt în starea asta.
//
// Ce numără: codurile scrise ca literal în Rust de producție, în cele două forme folosite în cod:
//   "error": "cod"                      (un răspuns JSON)
//   (404, "cod", "Propoziție…")         (un constructor de eroare cu stare, cod și text)
// „Cunoscut de interfață” înseamnă că același cod apare ca literal în app/, components/ sau lib/,
// în afara testelor. E o condiție necesară, nu suficientă: nu dovedește că propoziția e bună.
//
// Codurile necunoscute de azi stau pe o listă (scripts/disciplina/coduri-eroare-lista.json) care
// poate doar să scadă. Un cod NOU pe care interfața nu îl cunoaște oprește (ieșire 1).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { numara, pornireDinNouPermisa, verificaIstoriculListei } from './gard-nou.mjs'
import { randuriFaraTeste } from './texte-rust.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
export const FISIER_LISTA = path.join(aici, 'coduri-eroare-lista.json')
const REPO_LISTA = path.resolve(aici, '../..')
const CALE_LISTA = 'scripts/disciplina/coduri-eroare-lista.json'
// Inventarul a fost recalibrat când scanarea a început să continue după blocurile de test.
const LISTA_INITIALA = 'b51346d461724251b339269fe760bc0c708e2b9c'
const limiteCoduri = coduri => numara(coduri.map(cod => JSON.stringify(cod)))

const IN_RASPUNS = /"error"\s*:\s*"([a-z][a-z0-9_]{3,})"/g
const IN_CONSTRUCTOR = /\b[1-5]\d\d,\s*"([a-z][a-z0-9_]{3,})",\s*"[A-Z]/g
const FISIER_DE_TEST = /(?:^|\/)(?:tests?|benches|examples|fixtures?)\/|_tests\/|_tests?\.rs$|(?:^|\/)tests?\.rs$/

/** Codurile de eroare dintr-un fișier Rust; blocurile de test sunt sărite, ce e scris după ele se numără. */
export function coduriRust(text) {
  const gasite = new Set()
  for (const rand of randuriFaraTeste(text)) {
    if (/^\s*\/\//.test(rand)) continue
    // Un literal json! scris cu ghilimele scăpate arată la fel după ce se scot barele.
    const curat = rand.replaceAll('\\"', '"')
    for (const m of curat.matchAll(IN_RASPUNS)) gasite.add(m[1])
    for (const m of curat.matchAll(IN_CONSTRUCTOR)) gasite.add(m[1])
  }
  return gasite
}

/** cod → fișierele Rust care îl trimit. */
export function inventar(fisiere) {
  const coduri = new Map()
  for (const [cale, text] of fisiere) {
    if (!cale.endsWith('.rs') || FISIER_DE_TEST.test(cale)) continue
    for (const cod of coduriRust(text)) {
      if (!coduri.has(cod)) coduri.set(cod, [])
      coduri.get(cod).push(cale)
    }
  }
  return coduri
}

/** Ce e nou față de listă (oprește) și ce a ieșit de pe ea (lista se poate scurta). */
export function compara(necunoscute, lista) {
  const peLista = new Set(lista)
  const acum = new Set(necunoscute)
  return { noi: necunoscute.filter(cod => !peLista.has(cod)), iesite: lista.filter(cod => !acum.has(cod)) }
}

function masoara(repo, rev) {
  const git = (argv, opts = {}) => execFileSync('git', argv, { cwd: repo, maxBuffer: 1 << 30, ...opts })
  const cai = (rev ? git(['ls-tree', '-r', '--name-only', '-z', rev, '--', 'desktop']) : git(['ls-files', '-z', '--', 'desktop'])).toString('utf8').split('\0').filter(c => c.endsWith('.rs') && !FISIER_DE_TEST.test(c))
  let fisiere
  if (!rev) fisiere = cai.filter(c => existsSync(path.join(repo, c))).map(c => [c, readFileSync(path.join(repo, c), 'utf8')])
  else {
    const out = git(['cat-file', '--batch'], { input: cai.map(c => `${rev}:${c}`).join('\n') + '\n' })
    fisiere = []
    let pos = 0
    for (const cale of cai) {
      const capat = out.indexOf(10, pos)
      const marime = Number(out.subarray(pos, capat).toString('latin1').split(' ')[2])
      fisiere.push([cale, out.subarray(capat + 1, capat + 1 + marime).toString('utf8')])
      pos = capat + 1 + marime + 1
    }
  }
  const coduri = inventar(fisiere)
  // Un singur git grep pentru toate codurile: care apar ca literal în interfață.
  const cunoscute = new Set()
  const toate = [...coduri.keys()]
  for (let i = 0; i < toate.length; i += 400) {
    const felie = toate.slice(i, i + 400)
    const r = git(['grep', '-I', '-h', '-o', '-w', '-F', ...felie.flatMap(cod => ['-e', cod]), ...(rev ? [rev] : []), '--', 'app', 'components', 'lib', ':!**/*.test.*', ':!**/__tests__/**'], { stdio: ['pipe', 'pipe', 'ignore'] }).toString('utf8')
    for (const cod of r.split('\n')) if (cod) cunoscute.add(cod)
  }
  return { coduri, cunoscute }
}

function main(argv) {
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const repo = path.resolve(opt('repo') ?? REPO_LISTA)
  const document = existsSync(FISIER_LISTA) ? JSON.parse(readFileSync(FISIER_LISTA, 'utf8')) : {}
  const lista = document.coduri ?? []
  try {
    verificaIstoriculListei({
      repo: REPO_LISTA, cale: CALE_LISTA, lista: limiteCoduri(lista),
      initiala: LISTA_INITIALA, limite: vechi => limiteCoduri(vechi.coduri),
    })
  } catch (error) {
    console.error(`OPRIT: gardul codurilor de eroare: ${error.message.split('\n')[0]}`)
    return 1
  }
  let masurat
  try { masurat = masoara(repo, opt('rev')) } catch (cauza) {
    // git grep iese cu 1 când nu găsește nimic; orice altă eroare înseamnă că măsurătoarea nu s-a făcut.
    if (cauza.status !== 1) { console.error(`OPRIT: codurile nu au putut fi numărate: ${String(cauza.message).split('\n')[0]}`); return 1 }
    throw cauza
  }
  const { coduri, cunoscute } = masurat
  const necunoscute = [...coduri.keys()].filter(cod => !cunoscute.has(cod)).sort()
  const { noi, iesite } = compara(necunoscute, lista)
  if (argv.includes('--scrie-lista') && (!noi.length || (argv.includes('--porneste-din-nou') && pornireDinNouPermisa(REPO_LISTA, 'coduri-eroare')))) {
    // Trierea făcută de mână se păstrează: `pentruOm` rămâne submulțimea codurilor care mai sunt pe listă.
    const pentruOm = (document.pentruOm ?? []).filter(cod => necunoscute.includes(cod))
    writeFileSync(FISIER_LISTA, JSON.stringify({
      despre: 'Coduri de eroare trimise de Rust pe care interfața nu le cunoaște, moștenite. Lista poate doar să scadă. `pentruOm` e trierea făcută de mână: codurile la care omul poate face ceva și care merită propoziția lor; restul apar doar la un defect și rămân pe propoziția generală.',
      coduri: necunoscute, pentruOm,
    }, null, 1) + '\n')
    console.log(`Listă scrisă: ${necunoscute.length} coduri necunoscute de interfață, din ${coduri.size}; ${pentruOm.length} triate „pentru om”.`)
    return 0
  }
  const deArs = (document.pentruOm ?? []).filter(cod => necunoscute.includes(cod)).length
  if (argv.includes('--json')) console.log(JSON.stringify({ total: coduri.size, cunoscute: coduri.size - necunoscute.length, necunoscute: necunoscute.length, pentruOm: deArs, noi, iesite }, null, 1))
  else {
    for (const cod of noi) console.error(`OPRIT: cod de eroare nou pe care interfața nu îl cunoaște: ${cod} (${coduri.get(cod)[0]}). Alegeți-i o propoziție în fișierele de limbi, după cod.`)
    if (iesite.length) console.log(`NOTĂ: ${iesite.length} coduri de pe listă sunt acum cunoscute sau au dispărut; scurtați lista cu --scrie-lista.`)
    console.log(`Coduri de eroare din Rust: ${coduri.size}; cunoscute de interfață: ${coduri.size - necunoscute.length}; necunoscute: ${necunoscute.length}, din care ${deArs} la care omul poate face ceva; noi: ${noi.length}.`)
  }
  return noi.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
