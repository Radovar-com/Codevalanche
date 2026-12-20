#!/usr/bin/env node
// Cereri directe din ecrane: un ecran cere ceva în afara ferestrei doar prin ușa cu termen
// (lib/client-runtime/codevalancheRouteRequest.ts, `requestCodevalancheRoute`). O cerere directă
// poate aștepta la nesfârșit, deci niciun ecran nu adaugă una fără să fie în inventar, cu motiv.
//
//   node scripts/disciplina/cereri-directe.mjs [--json]
//
// Ce oprește (ieșire 1), în app/, components/, hooks/ și web-remote/ (fără app/api și fără teste):
//   - o cerere directă nouă: `fetch` (apel, `?? fetch`, `= fetch`, `window.fetch`),
//     `new XMLHttpRequest`, `new EventSource`, `new WebSocket`, `navigator.sendBeacon`;
//   - o renunțare nouă la termenul ușii: `timeoutMs: null`, `...CODEVALANCHE_ROUTE_NO_LIMIT`,
//     `codevalancheRouteFetchWithin(null)`;
//   - o cifră din listă mai mare decât ce se vede (cine scoate o cerere coboară cifra, ca să nu
//     mai poată reveni) și o excepție fără motiv.
// Lista: scripts/disciplina/garduri/cereri-directe.json. „exceptii” și „faraTermen” au fiecare
// motivul lor; „datorie” (locurile vechi) e 0 din 5 dec 2026 și închisă: orice intrare acolo oprește.
//
// Uneltele din acest dosar nu citesc mediul (process.env).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const LISTA = path.join(aici, 'garduri', 'cereri-directe.json')
const DOSARE = ['app', 'components', 'hooks', 'web-remote']

import ts from 'typescript'

const GLOBALE = new Set(['window', 'globalThis', 'self'])
const CONSTRUCTORI = new Set(['XMLHttpRequest', 'EventSource', 'WebSocket'])

/** `typeof fetch` / `typeof window.fetch`: întrebare despre existență, nu cerere. */
const subTypeof = nod => {
  for (let p = nod.parent; p; p = p.parent) {
    if (ts.isTypeOfExpression(p) || ts.isTypeQueryNode(p)) return true
    if (ts.isStatement(p) || ts.isBlock(p)) return false
  }
  return false
}

/** Pe arborele sintactic: comentariile, textele și expresiile regulate nu mai sunt numărate. */
function citesteSursa(sursa) {
  const fisier = ts.createSourceFile('x.tsx', sursa, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let directe = 0, faraTermen = 0
  const mergi = nod => {
    if (ts.isIdentifier(nod) && nod.text === 'fetch' && !subTypeof(nod)) {
      const p = nod.parent
      const eNume = (ts.isPropertyAccessExpression(p) && p.name === nod) || (ts.isPropertyAssignment(p) && p.name === nod)
        || ((ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p)
          || ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isBindingElement(p)
          || ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.name === nod)
        || ts.isTypeReferenceNode(p) || ts.isQualifiedName(p)
      if (!eNume) directe += 1
      else if (ts.isPropertyAccessExpression(p) && ts.isIdentifier(p.expression) && GLOBALE.has(p.expression.text)) directe += 1
    } else if (ts.isNewExpression(nod) && ts.isIdentifier(nod.expression) && CONSTRUCTORI.has(nod.expression.text)) directe += 1
    else if (ts.isCallExpression(nod) && ts.isPropertyAccessExpression(nod.expression) && nod.expression.name.text === 'sendBeacon') directe += 1
    else if (ts.isPropertyAssignment(nod) && ts.isIdentifier(nod.name) && nod.name.text === 'timeoutMs' && nod.initializer.kind === ts.SyntaxKind.NullKeyword) faraTermen += 1
    else if (ts.isIdentifier(nod) && nod.text === 'CODEVALANCHE_ROUTE_NO_LIMIT' && !ts.isImportSpecifier(nod.parent) && !ts.isExportSpecifier(nod.parent)
      && !(ts.isVariableDeclaration(nod.parent) && nod.parent.name === nod)) faraTermen += 1
    else if (ts.isCallExpression(nod) && ts.isIdentifier(nod.expression) && nod.expression.text === 'codevalancheRouteFetchWithin'
      && nod.arguments[0]?.kind === ts.SyntaxKind.NullKeyword) faraTermen += 1
    ts.forEachChild(nod, mergi)
  }
  mergi(fisier)
  return { directe, faraTermen }
}

/** Câte cereri directe are o sursă: apeluri și orice fel în care un ecran ajunge la fetch-ul browserului. */
export const numaraCereriDirecte = sursa => citesteSursa(sursa).directe

/** Câte cereri prin ușă renunță la termen (`timeoutMs: null`, `...CODEVALANCHE_ROUTE_NO_LIMIT`, `codevalancheRouteFetchWithin(null)`). */
export const numaraFaraTermen = sursa => citesteSursa(sursa).faraTermen

export function fisiereEcran(radacina = repo) {
  return execFileSync('git', ['ls-files', ...DOSARE], { cwd: radacina, encoding: 'utf8' })
    .split(/\r?\n/u)
    .filter(f => /\.(ts|tsx|mts|mjs)$/u.test(f) && !/\.d\.mts$/u.test(f) && !f.startsWith('app/api/') && !/\.test\./u.test(f) && !/(^|\/)__tests__\//u.test(f))
}

const voieDirecte = (lista, fisier) => lista.exceptii?.[fisier]?.cate ?? lista.datorie?.[fisier] ?? 0
const voieFaraTermen = (lista, fisier) => lista.faraTermen?.[fisier]?.cate ?? 0

/** vazut: { fisier: { directe, faraTermen } } → { opriri, total } */
export function judeca(lista, vazut) {
  const opriri = []
  let directe = 0, faraTermen = 0
  for (const [fisier, numar] of Object.entries(vazut)) {
    directe += numar.directe; faraTermen += numar.faraTermen
    const voie = voieDirecte(lista, fisier), voieFara = voieFaraTermen(lista, fisier)
    if (numar.directe > voie) opriri.push(`cerere directă nouă în ecran: ${fisier}: ${numar.directe} (voie ${voie}); treci-o prin requestCodevalancheRoute (are termen), sau scrie motivul în „exceptii”`)
    else if (numar.directe < voie) opriri.push(`ai scos o cerere directă: ${fisier}: ${numar.directe} (lista spune ${voie}); coboară cifra, ca să nu mai poată reveni`)
    if (numar.faraTermen > voieFara) opriri.push(`cerere fără termen nouă: ${fisier}: ${numar.faraTermen} × timeoutMs: null (voie ${voieFara}); lasă termenul ușii sau scrie motivul în „faraTermen”`)
    else if (numar.faraTermen < voieFara) opriri.push(`ai scos o cerere fără termen: ${fisier}: ${numar.faraTermen} (lista spune ${voieFara}); coboară cifra`)
  }
  for (const fisier of new Set([...Object.keys(lista.exceptii ?? {}), ...Object.keys(lista.datorie ?? {}), ...Object.keys(lista.faraTermen ?? {})])) {
    if (!(fisier in vazut)) opriri.push(`${fisier} nu mai are cereri de acest fel (sau nu mai există); scoate-l din listă`)
  }
  for (const [sectiune, intrari] of [['exceptii', lista.exceptii ?? {}], ['faraTermen', lista.faraTermen ?? {}]]) {
    for (const [fisier, intrare] of Object.entries(intrari)) {
      if (typeof intrare?.motiv !== 'string' || intrare.motiv.trim().length < 20) opriri.push(`„${sectiune}” ${fisier}: are nevoie de un motiv`)
      if (sectiune === 'exceptii' && fisier in (lista.datorie ?? {})) opriri.push(`${fisier} e fie excepție, fie datorie`)
    }
  }
  if (Object.keys(lista.datorie ?? {}).length) opriri.push('datoria veche e închisă (0 din 5 dec 2026): o cerere directă nouă trece prin ușă sau intră în „exceptii” cu motiv, nu în „datorie”')
  return { opriri, total: { directe, faraTermen } }
}

export function citesteTot(radacina = repo) {
  const vazut = {}
  for (const fisier of fisiereEcran(radacina)) {
    const sursa = readFileSync(path.join(radacina, fisier), 'utf8')
    const numar = citesteSursa(sursa)
    if (numar.directe || numar.faraTermen) vazut[fisier] = numar
  }
  return vazut
}

function main(argv) {
  if (!existsSync(LISTA)) {
    console.error('OPRIT: lipsește lista scripts/disciplina/garduri/cereri-directe.json')
    return 1
  }
  const lista = JSON.parse(readFileSync(LISTA, 'utf8'))
  const vazut = citesteTot()
  const { opriri, total } = judeca(lista, vazut)
  if (argv.includes('--json')) console.log(JSON.stringify({ total, opriri, vazut }, null, 1))
  for (const oprire of opriri) console.log(`OPRIT: ${oprire}`)
  const datorie = Object.values(lista.datorie ?? {}).reduce((a, b) => a + b, 0)
  console.log(`Cereri directe în ecrane: ${total.directe} (datorie veche ${datorie}), fără termen: ${total.faraTermen}; ${opriri.length} opriri.`)
  return opriri.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
