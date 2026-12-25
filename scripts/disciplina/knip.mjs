#!/usr/bin/env node
// Cod nefolosit, găsit de knip (urmărește importurile adevărate), ținut pe o listă care poate doar să scadă.
//
//   node scripts/disciplina/knip.mjs [--scrie] [--lungeste] [--json] [--fata-de <commit>]
//
// De ce există: lista de „cod mort” de până acum venea dintr-o căutare de text. Un nume pomenit într-un
// comentariu trecea drept folosit, iar un fișier chemat doar de teste trecea drept viu. knip pleacă de la
// intrările adevărate (knip.jsonc) și urmează importurile.
//
// Două priviri, amândouă pe listă:
//   produs   `knip --production`: ce nu ajunge în aplicație (inclusiv ce e ținut în viață doar de teste);
//   tot      `knip`: ce nu cheamă nimeni, nici testele, nici scripturile.
// Pentru fiecare: lista fișierelor nefolosite (pe nume) și numărul exporturilor și al dependențelor nefolosite.
//
// Oprește (ieșire 1) când apare un fișier nefolosit care nu e pe listă sau când un număr crește.
// `--scrie` scurtează lista la ce se vede acum; nu o lungește decât cu `--lungeste` (prima scriere, sau o
// hotărâre luată pe față). Fără listă, poarta îl arată ca „fără listă”, nu ca verde.
// `--fata-de <commit>` (poarta îl dă pe GitHub, cu ținta pull request-ului): lista însăși nu are voie să fie
// mai lungă decât la acel commit. Fără el, cineva ar putea lungi lista în același commit cu codul mort nou.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bazaDeJudecat } from './gard-nou.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const LISTA = path.join(aici, 'garduri', 'knip.json')
export const PRIVIRI = { produs: ['--production'], tot: [] }
const FELURI_EXPORT = ['exports', 'types', 'nsExports', 'nsTypes', 'enumMembers', 'classMembers', 'duplicates']
const FELURI_DEPENDENTA = ['dependencies', 'devDependencies', 'optionalPeerDependencies', 'unlisted', 'binaries', 'unresolved']

/**
 * Raportul JSON al lui knip → { fisiere: [nume sortate], exporturi: n, dependente: n }.
 * Îngăduitor cu forma: fișierele nefolosite pot veni ca listă sus (`files`) sau ca `files` pe fiecare
 * intrare din `issues`; elementele pot fi nume sau obiecte cu `name`.
 */
export function numara(raport) {
  const nume = x => (typeof x === 'string' ? x : x?.name ?? x?.file ?? x?.filePath)
  const fisiere = new Set((Array.isArray(raport.files) ? raport.files : []).map(nume).filter(Boolean))
  let exporturi = 0, dependente = 0
  for (const intrare of raport.issues ?? []) {
    if (intrare.files === true || (Array.isArray(intrare.files) && intrare.files.length)) fisiere.add(intrare.file)
    for (const fel of FELURI_EXPORT) exporturi += Array.isArray(intrare[fel]) ? intrare[fel].length : 0
    for (const fel of FELURI_DEPENDENTA) dependente += Array.isArray(intrare[fel]) ? intrare[fel].length : 0
  }
  return { fisiere: [...fisiere].map(f => f.replaceAll('\\', '/')).sort(), exporturi, dependente }
}

/** Ce e nou față de listă oprește; ce a dispărut de pe listă e o veste bună și se spune. */
export function judeca(privire, lista, acum) {
  const opriri = [], note = []
  const stiute = new Set(lista.fisiere)
  for (const f of acum.fisiere) if (!stiute.has(f)) opriri.push(`${privire}: fișier nefolosit nou: ${f}`)
  const plecate = lista.fisiere.filter(f => !acum.fisiere.includes(f)).length
  if (plecate) note.push(`${privire}: ${plecate} fișiere au plecat de pe listă; rulați cu --scrie`)
  for (const ce of ['exporturi', 'dependente']) {
    if (acum[ce] > lista[ce]) opriri.push(`${privire}: ${ce} nefolosite ${acum[ce]}, erau ${lista[ce]}`)
    else if (acum[ce] < lista[ce]) note.push(`${privire}: ${ce} nefolosite ${acum[ce]}, lista poate coborî de la ${lista[ce]}`)
  }
  return { opriri, note }
}

/** Lista nouă: mereu cel mult cea veche, dacă nu s-a cerut pe față lungirea ei. */
export function listaNoua(veche, acum, lungeste) {
  if (!veche || lungeste) return { fisiere: acum.fisiere, exporturi: acum.exporturi, dependente: acum.dependente }
  return {
    fisiere: veche.fisiere.filter(f => acum.fisiere.includes(f)),
    exporturi: Math.min(veche.exporturi, acum.exporturi),
    dependente: Math.min(veche.dependente, acum.dependente),
  }
}

/** Ce s-a lungit pe listă față de lista de la commitul de bază: fiecare rând oprește. */
export function ridicari(baza, lista) {
  const opriri = []
  if (!baza) return opriri
  if ((lista.numaiInTesteSiScripturi ?? Infinity) > (baza.numaiInTesteSiScripturi ?? Infinity)) opriri.push(`plafonul „numai în teste și scripturi” a urcat de la ${baza.numaiInTesteSiScripturi} la ${lista.numaiInTesteSiScripturi}`)
  for (const privire of Object.keys(PRIVIRI)) {
    const b = baza.priviri?.[privire], l = lista.priviri?.[privire]
    if (!b || !l) { if (b && !l) opriri.push(`${privire}: privirea a dispărut de pe listă`); continue }
    const stiute = new Set(b.fisiere)
    for (const f of l.fisiere) if (!stiute.has(f)) opriri.push(`${privire}: fișier adăugat pe listă: ${f}`)
    for (const ce of ['exporturi', 'dependente']) if (l[ce] > b[ce]) opriri.push(`${privire}: ${ce} pe listă ${l[ce]}, erau ${b[ce]}`)
  }
  return opriri
}

function listaLa(commit) {
  if (!commit || /^0+$/u.test(commit)) return { baza: null, nota: 'fără commit de bază; lista nu se compară' }
  try { execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: repo, stdio: 'ignore' }) } catch { return { eroare: `--fata-de ${commit}: nu e un commit cunoscut aici` } }
  try {
    const text = execFileSync('git', ['show', `${commit}:scripts/disciplina/garduri/knip.json`], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
    return { baza: JSON.parse(text) }
  } catch { return { baza: null, nota: `la ${commit.slice(0, 12)} nu exista listă; prima listă intră așa` } }
}

export const total = privit => Object.values(privit).reduce((n, p) => n + p.fisiere.length + p.exporturi + p.dependente, 0)

// O declarație poate deveni folosită numai de teste sau scripturi chiar când totalul scade.
function declaratii(raport) {
  const rezultat = new Set()
  for (const intrare of raport.issues ?? []) {
    const fisier = intrare.file.replaceAll('\\', '/')
    for (const fel of FELURI_EXPORT) {
      for (const simbol of intrare[fel] ?? []) {
        const locatie = parte => JSON.stringify([parte.name, parte.line, parte.col])
        const pozitii = Array.isArray(simbol) ? simbol.map(locatie).sort() : [locatie(simbol)]
        rezultat.add(JSON.stringify([fisier, fel, pozitii]))
      }
    }
  }
  return rezultat
}

export function numaiInTesteSiScripturi(produs, tot) {
  const nefolosite = declaratii(tot)
  return [...declaratii(produs)].filter(cheie => !nefolosite.has(cheie)).length
}

function ruleaza(argumente) {
  const binar = path.join(repo, 'node_modules', 'knip', 'bin', 'knip.js')
  if (!existsSync(binar)) return { eroare: 'knip nu e instalat (npm install --save-dev --save-exact knip)' }
  const r = spawnSync(process.execPath, [binar, '--config', 'knip.jsonc', '--reporter', 'json', '--no-exit-code', '--no-progress', ...argumente], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 30 })
  const inceput = r.stdout.indexOf('{')
  if (r.status !== 0 || inceput < 0) return { eroare: `knip a ieșit cu ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}` }
  try { return { raport: JSON.parse(r.stdout.slice(inceput)) } } catch (cauza) { return { eroare: `raportul lui knip nu e JSON: ${cauza.message}` } }
}

function main(argv) {
  const acum = {}
  const rapoarte = {}
  for (const [privire, argumente] of Object.entries(PRIVIRI)) {
    const r = ruleaza(argumente)
    if (r.eroare) { console.error(`OPRIT: ${privire}: ${r.eroare}`); return 1 }
    acum[privire] = numara(r.raport)
    rapoarte[privire] = r.raport
  }
  const numaiInTeste = numaiInTesteSiScripturi(rapoarte.produs, rapoarte.tot)
  const veche = existsSync(LISTA) ? JSON.parse(readFileSync(LISTA, 'utf8')) : null
  if (argv.includes('--json')) { console.log(JSON.stringify({ total: total(acum), numaiInTesteSiScripturi: numaiInTeste, ...acum }, null, 1)); return 0 }
  if (argv.includes('--scrie')) {
    const priviri = Object.fromEntries(Object.keys(PRIVIRI).map(p => [p, listaNoua(veche?.priviri?.[p], acum[p], argv.includes('--lungeste'))]))
    mkdirSync(path.dirname(LISTA), { recursive: true })
    const plafon = argv.includes('--lungeste') ? numaiInTeste : Math.min(veche?.numaiInTesteSiScripturi ?? numaiInTeste, numaiInTeste)
    writeFileSync(LISTA, JSON.stringify({ despre: 'Cod nefolosit moștenit, văzut de knip. Lista poate doar să scadă.', total: total(priviri), numaiInTesteSiScripturi: plafon, priviri }, null, 1) + '\n')
    console.log(`Scris: ${path.relative(repo, LISTA)} · ${total(priviri)} în total.`)
    return 0
  }
  if (!veche) { console.error('OPRIT: nu există listă; rulați o dată cu --scrie'); return 1 }
  let opriri = 0
  const k = argv.indexOf('--fata-de')
  const baza = k >= 0 ? bazaDeJudecat(repo, argv[k + 1], 'knip') : undefined
  if (baza) {
    const la = listaLa(baza)
    if (la.eroare) { console.error(`OPRIT: ${la.eroare}`); opriri++ }
    if (la.nota) console.log(`NOTĂ: ${la.nota}`)
    for (const o of ridicari(la.baza, veche)) { console.error(`OPRIT: lista knip s-a lungit față de ${baza.slice(0, 12)}: ${o}`); opriri++ }
  }
  if (!Number.isSafeInteger(veche.numaiInTesteSiScripturi) || numaiInTeste > veche.numaiInTesteSiScripturi) {
    console.error(`OPRIT: declarații folosite numai de teste sau scripturi: ${numaiInTeste}, plafon ${veche.numaiInTesteSiScripturi ?? 'lipsă'}.`)
    opriri++
  }
  for (const privire of Object.keys(PRIVIRI)) {
    const r = judeca(privire, veche.priviri[privire], acum[privire])
    for (const o of r.opriri) console.error(`OPRIT: ${o}`)
    for (const n of r.note) console.log(`NOTĂ: ${n}`)
    opriri += r.opriri.length
    console.log(`${privire}: ${acum[privire].fisiere.length} fișiere, ${acum[privire].exporturi} exporturi, ${acum[privire].dependente} dependențe nefolosite.`)
  }
  console.log(`Cod nefolosit: ${total(acum)} în total, pe listă ${veche.total}. ${opriri} noi.`)
  return opriri ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
