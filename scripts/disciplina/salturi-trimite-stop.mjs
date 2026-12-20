#!/usr/bin/env node
// Salturile Trimite și Stop (P03): câte funcții trece o apăsare până la cererea către furnizor.
//
//   node scripts/disciplina/salturi-trimite-stop.mjs [--fata-de <commit>] [--tinta] [--json]
//
// Traseul fiecărei acțiuni e scris în salturi-trimite-stop.json, pas cu pas: fișierul, funcția și
// apelul din corpul ei către pasul următor. Unealta citește sursa și oprește (ieșire 1) când:
//   - o funcție de pe traseu nu mai există sau nu mai conține apelul către pasul următor (un salt
//     nou pus la mijloc rupe lanțul: cine îl adaugă trebuie să-l scrie în listă, și numărul crește);
//   - apelul nu numește funcția pasului următor (în afară de pașii cu „prin”: HTTP, context, port);
//   - un pas cu „leaga” (un port): locul unde portul e legat nu mai conține legătura directă scrisă acolo
//     (de exemplu `startExternalRun: startCodevalancheAgentStudioExternalRun,`), deci între port și pasul
//     următor a apărut o funcție nouă;
//   - numărul salturilor trece de plafon;
//   - cu --fata-de: plafonul e mai mare decât era la acel commit (plafonul poate doar să scadă);
//   - cu --tinta: numărul trece de ținta treptei 3 (8 la Trimite, 6 la Stop).
// Un salt = un pas = o funcție care cheamă următoarea; ultimul pas cheamă furnizorul.
//
// Uneltele din acest dosar nu citesc mediul (process.env).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const LISTA = path.join(aici, 'salturi-trimite-stop.json')
const LISTA_RELATIVA = 'scripts/disciplina/salturi-trimite-stop.json'

const numeNod = nod => (nod.name && (ts.isIdentifier(nod.name) || ts.isStringLiteral(nod.name)) ? nod.name.text : undefined)

function corpuriTs(text, fisier) {
  const sursa = ts.createSourceFile(fisier, text, ts.ScriptTarget.Latest, true, fisier.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const gasite = []
  const mergi = (nod, parinti) => {
    let nume
    if ((ts.isFunctionDeclaration(nod) || ts.isMethodDeclaration(nod)) && nod.body) nume = numeNod(nod)
    else if ((ts.isVariableDeclaration(nod) || ts.isPropertyAssignment(nod)) && nod.initializer
      && (ts.isArrowFunction(nod.initializer) || ts.isFunctionExpression(nod.initializer))) nume = numeNod(nod)
    const acum = nume ? [...parinti, nume] : parinti
    if (nume) gasite.push({ cale: acum, text: (ts.isVariableDeclaration(nod) || ts.isPropertyAssignment(nod) ? nod.initializer : nod).getText(sursa) })
    ts.forEachChild(nod, copil => mergi(copil, acum))
  }
  mergi(sursa, [])
  return gasite
}

function inchide(text, de, deschide, inchideC) {
  let adancime = 0
  for (let i = de; i < text.length; i += 1) {
    const c = text[i]
    if (c === '"') { i += 1; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; continue }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i += 1; continue }
    if (c === deschide) adancime += 1
    else if (c === inchideC) { adancime -= 1; if (adancime === 0) return i + 1 }
  }
  return text.length
}

function corpuriRust(text) {
  const gasite = []
  for (const m of text.matchAll(/\bfn\s+([A-Za-z_]\w*)\s*(?:<[^>{]*>)?\s*\(/gu)) {
    const dupaParametri = inchide(text, m.index + m[0].length - 1, '(', ')')
    const urm = text.slice(dupaParametri).search(/[{;]/u)
    if (urm < 0 || text[dupaParametri + urm] === ';') continue
    const inceput = dupaParametri + urm
    gasite.push({ cale: [m[1]], text: text.slice(m.index, inchide(text, inceput, '{', '}')) })
  }
  return gasite
}

/** Corpul funcției `functie` („a>b” = b în interiorul lui a) din `text`; prima potrivire. */
export function corpFunctie(text, fisier, functie) {
  const cale = functie.split('>')
  const toate = fisier.endsWith('.rs') ? corpuriRust(text) : corpuriTs(text, fisier)
  const potrivit = toate.find(({ cale: c }) => c.at(-1) === cale.at(-1) && cale.slice(0, -1).every(parinte => c.slice(0, -1).includes(parinte)))
  return potrivit?.text
}

const scapa = s => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** Verifică un traseu pe sursa dată (`citeste(cale relativă) → text | undefined`). */
export function verificaTraseu(id, traseu, citeste, { tinta = false } = {}) {
  const opriri = []
  traseu.pasi.forEach((pas, i) => {
    const text = citeste(pas.fisier)
    if (text === undefined) { opriri.push(`OPRIT ${id} pasul ${i + 1}: fișierul ${pas.fisier} nu mai există`); return }
    const corp = corpFunctie(text, pas.fisier, pas.functie)
    if (!corp) { opriri.push(`OPRIT ${id} pasul ${i + 1}: funcția ${pas.functie} nu mai e în ${pas.fisier}`); return }
    if (!corp.includes(pas.cheama)) { opriri.push(`OPRIT ${id} pasul ${i + 1}: ${pas.functie} (${pas.fisier}) nu mai cheamă direct „${pas.cheama}” — un salt nou pe traseu se scrie în ${LISTA_RELATIVA}`); return }
    if (pas.leaga) {
      const sursaLeaga = citeste(pas.leaga.fisier)
      const corpLeaga = sursaLeaga === undefined ? undefined : corpFunctie(sursaLeaga, pas.leaga.fisier, pas.leaga.functie)
      if (!corpLeaga || !corpLeaga.includes(pas.leaga.contine)) {
        opriri.push(`OPRIT ${id} pasul ${i + 1}: portul din ${pas.functie} nu mai e legat direct („${pas.leaga.contine}” lipsește din ${pas.leaga.functie}, ${pas.leaga.fisier}) — o funcție pusă între port și pasul următor e un salt și se scrie în ${LISTA_RELATIVA}`)
      }
    }
    const urmator = traseu.pasi[i + 1]
    if (urmator && !pas.prin && !new RegExp(`\\b${scapa(urmator.functie.split('>').at(-1))}\\b`, 'u').test(pas.cheama)) {
      opriri.push(`OPRIT ${id} pasul ${i + 1}: apelul „${pas.cheama}” nu numește pasul următor ${urmator.functie}; scrie „prin” dacă legătura e indirectă`)
    }
  })
  const salturi = traseu.pasi.length
  if (salturi > traseu.plafon) opriri.push(`OPRIT ${id}: ${salturi} salturi, plafonul e ${traseu.plafon}`)
  if (tinta && salturi > traseu.tinta) opriri.push(`OPRIT ${id}: ${salturi} salturi, ținta treptei 3 e ${traseu.tinta}`)
  return { salturi, opriri }
}

/** Plafoanele pot doar să scadă față de lista de la un commit de bază. */
export function plafoaneRidicate(acum, inainte) {
  if (!inainte) return []
  return Object.entries(acum.trasee).flatMap(([id, traseu]) => {
    const vechi = inainte.trasee?.[id]
    const opriri = []
    if (vechi && traseu.plafon > vechi.plafon) opriri.push(`OPRIT ${id}: plafonul a crescut de la ${vechi.plafon} la ${traseu.plafon}`)
    if (vechi && traseu.tinta > vechi.tinta) opriri.push(`OPRIT ${id}: ținta a crescut de la ${vechi.tinta} la ${traseu.tinta}`)
    return opriri
  }).concat(Object.keys(inainte.trasee ?? {}).filter(id => !acum.trasee[id]).map(id => `OPRIT ${id}: traseul a fost scos din listă`))
}

export function verificaTot(lista, citeste, optiuni = {}) {
  const rezultate = Object.fromEntries(Object.entries(lista.trasee).map(([id, traseu]) => [id, verificaTraseu(id, traseu, citeste, optiuni)]))
  return rezultate
}

function citesteDinRepo(cale) {
  try { return readFileSync(path.join(repo, cale), 'utf8') } catch { return undefined }
}

function main(argv) {
  const lista = JSON.parse(readFileSync(LISTA, 'utf8'))
  const tinta = argv.includes('--tinta')
  const rezultate = verificaTot(lista, citesteDinRepo, { tinta })
  const opriri = Object.values(rezultate).flatMap(r => r.opriri)
  const j = argv.indexOf('--fata-de')
  if (j >= 0 && !/^0+$/u.test(argv[j + 1] ?? '')) {
    let inainte
    try { inainte = JSON.parse(execFileSync('git', ['show', `${argv[j + 1]}:${LISTA_RELATIVA}`], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) } catch { inainte = undefined }
    opriri.push(...plafoaneRidicate(lista, inainte))
  }
  if (argv.includes('--json')) console.log(JSON.stringify(Object.fromEntries(Object.entries(rezultate).map(([id, r]) => [id, { salturi: r.salturi, plafon: lista.trasee[id].plafon, tinta: lista.trasee[id].tinta }]))))
  for (const oprire of opriri) console.log(oprire)
  const rezumat = Object.entries(rezultate).map(([id, r]) => `${id} ${r.salturi} (plafon ${lista.trasee[id].plafon}, ținta ${lista.trasee[id].tinta})`).join(', ')
  console.log(`Salturi: ${rezumat}. ${opriri.length === 0 ? 'VERDE' : `ROȘU · ${opriri.length} opriri`}`)
  return opriri.length === 0 ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
