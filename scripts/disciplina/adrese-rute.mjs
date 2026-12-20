#!/usr/bin/env node
// Adrese de rute scrise de mână în ecrane (P07): fiecare adresă `/api/...` din codul interfeței
// se construiește din catalogul generat (`codevalancheRoutePath("/api/...", ...)`), care nu
// compilează pentru o rută pe care Rust nu o declară.
//
//   node scripts/disciplina/adrese-rute.mjs [--fata-de <commit>] [--scrie] [--json]
//
// Ce oprește (ieșire 1): o adresă `/api/...` scrisă de mână nouă în app/, lib/, components/,
// hooks/ sau web-remote/ (în afara primului argument al lui codevalancheRoutePath și a codului
// generat), sau o listă moștenită care crește față de --fata-de. `--scrie` coboară lista la ce
// se vede acum; nu o ridică.
//
// Uneltele din acest dosar nu citesc mediul (process.env).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
const LISTA = 'scripts/disciplina/garduri/adrese-rute.json'
const DOSARE = ['app', 'lib', 'components', 'hooks', 'web-remote']
export const sursaUi = cale => /\.(?:tsx?|mts|mjs|js|jsx)$/u.test(cale) && !/\.d\.ts$/u.test(cale)
  && !/\.(?:test|spec)\./u.test(cale) && !cale.startsWith('lib/generated/') && !/(?:^|\/)(?:tests?|__tests__)\//u.test(cale)

const SPATII = new Set(['/api', '/api/codevalanche', '/api/codevalanche-desktop'])

/** Adresele `/api/...` scrise de mână într-un fișier: [{ cale, rand, adresa }]. Un program de linie de
 * comandă (începe cu `#!`) nu e cod de interfață. */
export function adreseScrise(cale, text) {
  if (!text.includes('/api/') || text.startsWith('#!')) return []
  const sf = ts.createSourceFile(cale, text, ts.ScriptTarget.Latest, true, cale.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const gasite = []
  const vizita = nod => {
    const inceput = ts.isStringLiteral(nod) || ts.isNoSubstitutionTemplateLiteral(nod) ? nod.text
      : ts.isTemplateExpression(nod) ? nod.head.text : undefined
    if (inceput !== undefined && inceput.startsWith('/api/')) {
      const parinte = nod.parent
      const dinCatalog = ts.isCallExpression(parinte) && parinte.arguments[0] === nod
        && /(?:^|\.)codevalancheRoutePath$/u.test(parinte.expression.getText(sf))
      const tip = ts.isLiteralTypeNode(parinte) || ts.isImportDeclaration(parinte) || ts.isExportDeclaration(parinte)
      // Ca în harta acoperirii (teste/genereaza-acoperire.mjs): o comparație de egalitate sau de
      // prefix recunoaște o adresă, nu o cheamă; spațiile de nume goale nu sunt rute.
      const comparatie = (ts.isBinaryExpression(parinte) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(parinte.operatorToken.kind))
        || (ts.isCallExpression(parinte) && parinte.arguments[0] === nod && ts.isPropertyAccessExpression(parinte.expression)
          && parinte.expression.name.text === 'startsWith')
      if (!dinCatalog && !tip && !comparatie && !SPATII.has(inceput.replace(/\/+$/u, ''))) {
        gasite.push({ cale, rand: sf.getLineAndCharacterOfPosition(nod.getStart(sf)).line + 1, adresa: inceput.split('?')[0] })
      }
    }
    ts.forEachChild(nod, vizita)
  }
  vizita(sf)
  return gasite
}

export function chei(adrese) {
  const contor = new Map()
  for (const { cale, adresa } of adrese) contor.set(`${cale}|${adresa}`, (contor.get(`${cale}|${adresa}`) ?? 0) + 1)
  return Object.fromEntries([...contor].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** Adresele peste listă și cheile listei care au crescut față de lista veche. */
export function compara(adrese, lista, veche = lista) {
  const ramase = new Map(Object.entries(lista))
  const noi = adrese.filter(({ cale, adresa }) => {
    const cheie = `${cale}|${adresa}`
    const loc = ramase.get(cheie) ?? 0
    ramase.set(cheie, loc - 1)
    return loc <= 0
  })
  const ridicate = Object.keys(lista).filter(cheie => lista[cheie] > (veche[cheie] ?? 0))
  return { noi, ridicate }
}

const git = argv => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] })

function main(argv) {
  const cai = git(['ls-files', '-z', '-co', '--exclude-standard', '--', ...DOSARE]).split('\0').filter(Boolean)
    .filter(cale => sursaUi(cale) && existsSync(path.join(repo, cale)))
  const adrese = cai.flatMap(cale => adreseScrise(cale, readFileSync(path.join(repo, cale), 'utf8')))
  const fisierLista = path.join(repo, LISTA)
  const lista = existsSync(fisierLista) ? JSON.parse(readFileSync(fisierLista, 'utf8')).adrese : chei(adrese)
  const i = argv.indexOf('--fata-de')
  let veche = lista
  if (i >= 0 && !/^0+$/u.test(argv[i + 1] ?? '')) {
    try { veche = JSON.parse(git(['show', `${argv[i + 1]}:${LISTA}`])).adrese } catch { veche = lista }
  }
  const { noi, ridicate } = compara(adrese, lista, veche)
  for (const { cale, rand, adresa } of noi) console.error(`OPRIT: adresă de rută scrisă de mână nouă: ${cale}:${rand} (${adresa}). Construiește-o cu codevalancheRoutePath din lib/generated/contracts/workspace-routes.`)
  for (const cheie of ridicate) console.error(`OPRIT: lista adreselor scrise de mână a crescut: ${cheie}.`)
  if (noi.length || ridicate.length) return 1
  if (argv.includes('--scrie')) {
    writeFileSync(fisierLista, JSON.stringify({
      despre: 'Adrese /api/... scrise de mână în codul interfeței, moștenite. Lista poate doar să scadă; ținta e zero (P07).',
      adrese: chei(adrese),
    }, null, 1) + '\n')
  }
  if (argv.includes('--json')) console.log(JSON.stringify({ adrese: adrese.length, fisiere: new Set(adrese.map(a => a.cale)).size }))
  console.log(`Adrese de rute scrise de mână: ${adrese.length} moștenite în ${new Set(adrese.map(a => a.cale)).size} fișiere, niciuna nouă.`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
