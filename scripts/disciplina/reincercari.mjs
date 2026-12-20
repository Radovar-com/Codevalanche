#!/usr/bin/env node
// Reîncercări cu capăt: fiecare politică de reîncercare din ecrane se oprește singură, după un
// număr de încercări sau la un termen, ca o dependență blocată să nu fie întrebată la nesfârșit.
//
//   node scripts/disciplina/reincercari.mjs [--json] [--inventar]
//
// Ce e „reîncercare” (în app/, components/, hooks/, web-remote/ și lib/client-runtime/, fără
// app/api și fără teste):
//   - o buclă (for / while / do) care numără încercările: un nume ca attempt, attempts, tries,
//     retries, retry, failures, declarat în antetul ei sau crescut în ea;
//     (și orice nume care se termină în Attempts, Tries, Retries, RetryCount, Failures, Polls);
//   - o reprogramare (setTimeout, clock.setTimeout, schedule) care crește un astfel de numărător,
//     în ea sau în funcția care o pune (`setAttempt(n => n + 1)`, `attempt += 1; setTimeout(ask)`).
// Ce e „capăt verificat”: numărătorul comparat cu o limită (<, <=, >, >=, ===) în condiția
// buclei sau într-un `if` din aceeași funcție care iese (return / throw / break); ori un termen:
// un `if` care iese când un ceas depășește un prag (`Date.now()` / `performance.now()` comparat).
// Ce oprește (ieșire 1): o reîncercare fără capăt verificat care nu e în lista
// scripts/disciplina/garduri/reincercari.json („fara-capat”, fiecare cu motivul ei: cum se
// termină totuși); o intrare din listă care nu mai e folosită.
//
// Uneltele din acest dosar nu citesc mediul (process.env).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const LISTA = path.join(aici, 'garduri', 'reincercari.json')
export const DOSARE = ['app', 'components', 'hooks', 'web-remote', 'lib/client-runtime']

const NUMARATOR = /^(?:attempts?|attemptNumber|tries|retries|retry(?:Count)?|failures|[a-z]\w*(?:Attempts?|Tries|Retries|RetryCount|Failures|Polls))$/u
const SETTER = /^set(?:Attempts?|Tries|Retries|RetryCount|Failures)$/u
const COMPARATII = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken])

const numeNumarator = nod => ts.isIdentifier(nod) && NUMARATOR.test(nod.text) ? nod.text : undefined

/** Numele numărătoarelor crescute sau declarate într-un nod. */
function numaratori(nod, gasite = new Set()) {
  const mergi = n => {
    if (ts.isVariableDeclaration(n) && numeNumarator(n.name)) gasite.add(n.name.text)
    if ((ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) && n.operator === ts.SyntaxKind.PlusPlusToken && numeNumarator(n.operand)) gasite.add(n.operand.text)
    if (ts.isBinaryExpression(n) && [ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.EqualsToken].includes(n.operatorToken.kind) && numeNumarator(n.left)
      && !(ts.isVariableDeclarationList(n.parent))) gasite.add(n.left.text)
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && SETTER.test(n.expression.text)) {
      gasite.add(n.expression.text.slice(3, 4).toLowerCase() + n.expression.text.slice(4))
    }
    ts.forEachChild(n, mergi)
  }
  mergi(nod)
  return gasite
}

/** Numărătoarele crescute direct în corpul unei funcții (fără funcțiile din ea). */
function numaratoriDirecti(functie) {
  const gasite = new Set()
  const mergi = n => {
    if (n !== functie && ts.isFunctionLike(n)) return
    if ((ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) && n.operator === ts.SyntaxKind.PlusPlusToken && numeNumarator(n.operand)) gasite.add(n.operand.text)
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && numeNumarator(n.left)) gasite.add(n.left.text)
    ts.forEachChild(n, mergi)
  }
  mergi(functie)
  return gasite
}

/** O comparație a unui numărător cu o limită, sau a unui ceas cu un prag. */
function compara(expr, nume, intervale = new Set()) {
  let da = false
  const mergi = n => {
    if (da) return
    if (ts.isBinaryExpression(n) && COMPARATII.has(n.operatorToken.kind)) {
      const parti = [n.left, n.right].map(p => (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) ? p.operand : p)
      if (parti.some(p => ts.isIdentifier(p) && nume.has(p.text))) da = true
      // O listă de așteptări citită cu numărătorul: capătul e lungimea ei (`DELAYS[n] === undefined`).
      if (parti.some(p => p.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(p) && p.text === 'undefined'))
        && parti.some(p => ts.isIdentifier(p) && intervale.has(p.text))) da = true
      if (parti.some(p => /\b(?:Date|performance)\.now\(\)|\bnow\(\)|deadline|Deadline|budget|Budget/u.test(p.getText()))) da = true
    }
    if (ts.isPropertyAccessExpression(n) && /^(?:aborted)$/u.test(n.name.text) && /deadline|budget|lifetime/iu.test(n.expression.getText())) da = true
    ts.forEachChild(n, mergi)
  }
  mergi(expr)
  return da
}

/** Reprogramarea stă sub condiție: încercarea următoare e pusă doar cât limita o permite. */
const reprogrameaza = nod => {
  let da = false
  const mergi = n => {
    if (da) return
    if (ts.isCallExpression(n) && /(?:^|\.)(?:setTimeout|schedule)$/u.test(n.expression.getText())) da = true
    ts.forEachChild(n, mergi)
  }
  mergi(nod)
  return da
}

const iese = nod => {
  let da = false
  const mergi = n => {
    if (da || (n !== nod && ts.isFunctionLike(n))) return
    // `continue` pus sub limită: singurul drum înapoi în buclă trece prin comparație.
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n)) da = true
    else if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && /throwIfAborted$/u.test(n.expression.expression.getText())) da = true
    ts.forEachChild(n, mergi)
  }
  mergi(nod)
  return da
}

/** Un `if` (sau un ternar cu return) care iese când numărătorul / ceasul trece de limită, oriunde în `domeniu`. */
function areIesire(domeniu, nume) {
  let da = false
  const intervale = new Set()
  const aduna = n => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isElementAccessExpression(n.initializer)
      && ts.isIdentifier(n.initializer.argumentExpression) && nume.has(n.initializer.argumentExpression.text)) intervale.add(n.name.text)
    ts.forEachChild(n, aduna)
  }
  aduna(domeniu)
  const compara2 = e => compara(e, nume, intervale)
  const mergi = n => {
    if (da) return
    if (ts.isIfStatement(n) && compara2(n.expression) && (iese(n.thenStatement) || (n.elseStatement && iese(n.elseStatement)) || reprogrameaza(n.thenStatement))) da = true
    if (ts.isConditionalExpression(n) && compara2(n.condition)) da = true
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && compara2(n.left)) da = true
    if ((ts.isWhileStatement(n) || ts.isDoStatement(n)) && compara2(n.expression)) da = true
    if (ts.isForStatement(n) && n.condition && compara2(n.condition)) da = true
    // Termenul ușii: un semnal de termen pus pe fiecare încercare (AbortSignal.timeout).
    if (ts.isCallExpression(n) && /AbortSignal\.timeout$/u.test(n.expression.getText())) da = true
    ts.forEachChild(n, mergi)
  }
  mergi(domeniu)
  return da
}

const functiaDinJur = nod => {
  for (let p = nod.parent; p; p = p.parent) if (ts.isFunctionLike(p) || ts.isSourceFile(p)) return p
  return nod.getSourceFile()
}

/** Un fișier → reîncercările lui fără capăt verificat: [{ linie, ce }]. */
export function citesteReincercari(text, numeFisier = 'x.tsx') {
  const sursa = ts.createSourceFile(numeFisier, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const gasite = [], toate = []
  let total = 0
  const linie = n => sursa.getLineAndCharacterOfPosition(n.getStart(sursa)).line + 1
  const mergi = n => {
    const bucla = ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)
    const reprogramare = ts.isCallExpression(n) && /(?:^|\.)(?:setTimeout|schedule)$/u.test(n.expression.getText()) && n.arguments[0] && (ts.isFunctionLike(n.arguments[0]) || ts.isIdentifier(n.arguments[0]))
    if (bucla || reprogramare) {
      // O reprogramare numără și încercările crescute în funcția care o pune (`attempt += 1; setTimeout(ask)`).
      const nume = bucla ? numaratori(n) : ts.isIdentifier(n.arguments[0]) ? numaratoriDirecti(functiaDinJur(n)) : numaratori(n.arguments[0], numaratoriDirecti(functiaDinJur(n)))
      if (nume.size) {
        total += 1
        const capat = (bucla && areIesire(n, nume)) || areIesire(functiaDinJur(n), nume)
        const loc = { linie: linie(n), ce: `${bucla ? 'buclă' : 'setTimeout'} cu ${[...nume].join(', ')}`, capat }
        toate.push(loc)
        if (!capat) gasite.push({ linie: loc.linie, ce: loc.ce })
      }
    }
    ts.forEachChild(n, mergi)
  }
  mergi(sursa)
  return { total, faraCapat: gasite, toate }
}

export function fisiere(radacina = repo) {
  return execFileSync('git', ['ls-files', ...DOSARE], { cwd: radacina, encoding: 'utf8' })
    .split(/\r?\n/u)
    .filter(f => /\.(ts|tsx|mts|mjs)$/u.test(f) && !/\.d\.mts$/u.test(f) && !f.startsWith('app/api/') && !/\.test\./u.test(f) && !/(^|\/)__tests__\//u.test(f))
}

export function citesteTot(radacina = repo) {
  const vazut = {}, inventar = {}
  let total = 0
  for (const f of fisiere(radacina)) {
    const text = readFileSync(path.join(radacina, f), 'utf8')
    if (!/attempt|retr|tries|failures|setTimeout/iu.test(text)) continue
    const r = citesteReincercari(text, f)
    total += r.total
    if (r.toate.length) inventar[f] = r.toate
    if (r.faraCapat.length) vazut[f] = r.faraCapat
  }
  return { vazut, total, inventar }
}

export function judeca(lista, vazut) {
  const opriri = []
  const iertate = lista['fara-capat'] ?? {}
  for (const [f, locuri] of Object.entries(vazut)) {
    const voie = iertate[f]?.cate ?? 0
    if (locuri.length > voie) opriri.push(`reîncercare fără capăt verificat: ${f}:${locuri.map(l => `${l.linie} (${l.ce})`).join(', ')}; pune o limită de încercări sau un termen, sau scrie în listă cum se termină`)
    else if (locuri.length < voie) opriri.push(`${f}: ${locuri.length} reîncercări fără capăt (lista spune ${voie}); coboară cifra`)
  }
  for (const [f, intrare] of Object.entries(iertate)) {
    if (!(f in vazut)) opriri.push(`${f} nu mai are reîncercări fără capăt; scoate-l din listă`)
    if (typeof intrare?.motiv !== 'string' || intrare.motiv.trim().length < 20) opriri.push(`${f}: are nevoie de un motiv (cum se termină)`)
  }
  return { opriri }
}

function main(argv) {
  if (!existsSync(LISTA)) {
    console.error('OPRIT: lipsește lista scripts/disciplina/garduri/reincercari.json')
    return 1
  }
  const lista = JSON.parse(readFileSync(LISTA, 'utf8'))
  const { vazut, total, inventar } = citesteTot()
  const { opriri } = judeca(lista, vazut)
  if (argv.includes('--json')) console.log(JSON.stringify({ total, vazut, opriri, inventar }, null, 1))
  if (argv.includes('--inventar')) for (const [f, locuri] of Object.entries(inventar)) for (const l of locuri) console.log(`${l.capat ? 'capăt ' : 'FĂRĂ  '} ${f}:${l.linie} ${l.ce}`)
  for (const o of opriri) console.log(`OPRIT: ${o}`)
  const faraCapat = Object.values(vazut).reduce((a, b) => a + b.length, 0)
  console.log(`Reîncercări în ecrane: ${total}, cu capăt verificat: ${total - faraCapat}, fără capăt: ${faraCapat} (în listă, cu motiv: ${Object.values(lista['fara-capat'] ?? {}).reduce((a, b) => a + b.cate, 0)}); ${opriri.length} opriri.`)
  return opriri.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
