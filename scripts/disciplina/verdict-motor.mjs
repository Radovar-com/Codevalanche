#!/usr/bin/env node
// P09 T2 (execuția 36): interfața afișează verdictul motorului; codul client nu decide singur starea finală a unei rulări.
//
//   node scripts/disciplina/verdict-motor.mjs              verifică copia; OPRIT pentru fiecare abatere nouă
//   node scripts/disciplina/verdict-motor.mjs --scrie-lista  rescrie lista abaterilor vechi (doar cu acord)
//
// Ce oprește, în codul de produs din app/ și lib/agent/ (fără teste, Vitrina și cazurile de stare UI):
//   R1 `nativeRunStatus` / `nativeTerminalOutcome` scrise cu o valoare literală: sunt cuvântul motorului, clientul doar le copiază;
//   R2 o proiecție copiată (`{ ...projection, status: "cancelled" }`) căreia clientul îi pune singur un status final;
//   R3 `x.status = "finished"` pe o proiecție sau o rulare;
//   R4 reducerea jurnalului în interfață (`replayCodevalancheAgentRun`, `reduceCodevalancheAgentRunState`,
//      `applyCodevalancheChatKernelEvent`) în app/: statusul afișat vine din citirea motorului;
//   R5 scriitorul proiecției din Studio scrie fără regula verdictului (`holdCodevalancheAgentStudioEngineVerdict`).
// P09 T3 (execuția 36, „cele două creiere”): în codul ecranului -- fișierele din app/ și tot ce importă ele, ca valoare,
// din lib/ -- și:
//   R4 reductorul nucleului chemat și din lib/ (nu doar din app/);
//   R6 o comparație cu un eveniment de ciclu de viață al rulării (`kind === "run.cancelled"`, `case "run.finished":`):
//      ecranul nu hotărăște din evenimente brute că rularea s-a oprit, s-a încheiat sau s-a reluat;
//   R7 o scriere a unei faze a rulării (`x.status = "cancel_requested"` … ) sau a lui `x.cancelRequested`.
// P09 P9 (execuția 36): R8 reductorul jurnalului (`codevalancheAgentRunStateReducer.ts`, `codevalancheAgentRunReplay.ts`,
//   `codevalancheChatKernelState.ts`) și nucleul platformei care îl încarcă nu intră în pachetul ecranului, deloc
//   (fără listă): rămân doar pentru motorul Node și testul tabelului. Ecranul ia starea din citirea motorului.
// Inventarul excepțiilor se află în directorul acestei reguli.
// Abaterile care existau deja stau în verdict-motor-lista.json (cheie: fișier|regulă|context); doar cele noi opresc.
import { globSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const LISTA = path.join(repo, 'scripts/disciplina/verdict-motor-lista.json')
const FINALE = new Set(['cancelled', 'finished', 'failed', 'external_diff_decided', 'stopped'])
const REDUCTOARE = new Set(['replayCodevalancheAgentRun', 'reduceCodevalancheAgentRunState', 'applyCodevalancheChatKernelEvent', 'replayCodevalancheAgentRunState'])
const EVENIMENTE_CICLU = new Set(['run.cancel.requested', 'run.cancelled', 'run.finished', 'run.failed', 'run.recovery.decision'])
const FAZE = new Set(['cancel_requested', 'waiting_approval', 'waiting_user_input', 'interrupted'])
const SCRIITOR = 'app/studio/_components/containers/useCodevalancheDesktopAgentRunActions.ts'
export const DOAR_MOTOR = Object.freeze([
  'lib/agent/codevalancheAgentEventLogValidation.ts',
  'lib/agent/codevalancheAgentRunStateReducer.ts',
  'lib/agent/codevalancheAgentRunReplay.ts',
  'lib/agent/codevalancheChatKernelState.ts',
  'lib/agent/codevalancheAgentPlatformKernel.ts',
])
const exclus = cale => /(?:^|\/)(?:vitrina|__tests__)\//u.test(cale) || /\.(?:test|spec)\.[cm]?tsx?$/u.test(cale)
  || /codevalancheStudioUiStateOverride/u.test(cale) || /\.d\.[cm]?ts$/u.test(cale)

const literal = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null
const numeProprietate = node => node?.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : null
const textExpresie = (node, ast) => node.getText(ast).replace(/\s+/gu, ' ').slice(0, 80)

function context(node, ast) {
  for (let parinte = node.parent; parinte; parinte = parinte.parent) {
    if ((ts.isFunctionLike(parinte) || ts.isVariableDeclaration(parinte)) && parinte.name && ts.isIdentifier(parinte.name)) return parinte.name.text
  }
  return path.basename(ast.fileName)
}

/** Abaterile dintr-un fișier: [{ cale, rand, regula, cheie, text }]. `ecran`: fișierul ajunge în pachetul ecranului. */
export function masoaraVerdictClient(cale, text, { ecran = cale.startsWith('app/') } = {}) {
  const ast = ts.createSourceFile(cale, text.replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, true, cale.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const gasite = []
  const adauga = (node, regula) => gasite.push({
    cale, rand: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, regula,
    cheie: `${cale}|${regula}|${context(node, ast)}`, text: textExpresie(node, ast),
  })
  const esteKind = expr => (ts.isPropertyAccessExpression(expr) && expr.name.text === 'kind') || (ts.isIdentifier(expr) && expr.text === 'kind')
  function viziteaza(node) {
    if (ts.isPropertyAssignment(node)) {
      const nume = numeProprietate(node)
      if ((nume === 'nativeRunStatus' || nume === 'nativeTerminalOutcome') && literal(node.initializer) !== null) adauga(node, 'R1')
      if (nume === 'status' && FINALE.has(literal(node.initializer) ?? '') && ts.isObjectLiteralExpression(node.parent)
        && node.parent.properties.some(p => ts.isSpreadAssignment(p) && /projection|run(?:State)?$/iu.test(p.expression.getText(ast)))) adauga(node, 'R2')
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)
      && node.left.name.text === 'status' && FINALE.has(literal(node.right) ?? '')
      && /projection|run/iu.test(node.left.expression.getText(ast))) adauga(node, 'R3')
    if (ecran && ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind)) {
      const [a, b] = [node.left, node.right]
      if ((esteKind(a) && EVENIMENTE_CICLU.has(literal(b) ?? '')) || (esteKind(b) && EVENIMENTE_CICLU.has(literal(a) ?? ''))) adauga(node, 'R6')
    }
    if (ecran && ts.isCaseClause(node) && EVENIMENTE_CICLU.has(literal(node.expression) ?? '')) adauga(node, 'R6')
    if (ecran && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['has', 'includes'].includes(node.expression.name.text)
      && node.arguments.length === 1 && esteKind(node.arguments[0])) {
      const tinta = node.expression.expression
      const elemente = ts.isArrayLiteralExpression(tinta) ? tinta.elements : []
      if (elemente.some(e => EVENIMENTE_CICLU.has(literal(e) ?? '')) || /TERMINAL_EVENT|RUN_END|LIFECYCLE/iu.test(tinta.getText(ast))) adauga(node, 'R6')
    }
    if (ecran && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      const camp = node.left.name.text
      if ((camp === 'status' && FAZE.has(literal(node.right) ?? '')) || camp === 'cancelRequested') adauga(node, 'R7')
    }
    if (ecran && ts.isCallExpression(node)) {
      const chemat = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : null
      if (chemat && REDUCTOARE.has(chemat)) adauga(node, 'R4')
    }
    ts.forEachChild(node, viziteaza)
  }
  viziteaza(ast)
  if (cale === SCRIITOR && !/holdCodevalancheAgentStudioEngineVerdict\(readProjection\(key\), incoming\)/u.test(text)) {
    gasite.push({ cale, rand: 1, regula: 'R5', cheie: `${cale}|R5|writer`, text: 'scriitorul proiecției nu trece prin holdCodevalancheAgentStudioEngineVerdict' })
  }
  return gasite
}

const normal = cale => cale.replaceAll('\\', '/')

/** Importurile de valoare ale unui fișier (fără `import type`, `export type`, nici importurile doar cu `type` în acolade). */
export function importuriValoare(cale, text) {
  const ast = ts.createSourceFile(cale, text, ts.ScriptTarget.Latest, false, cale.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const gasite = []
  const doarTipuri = legaturi => legaturi && ts.isNamedImports(legaturi) && legaturi.elements.length > 0 && legaturi.elements.every(e => e.isTypeOnly)
  for (const st of ast.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const c = st.importClause
      if (c && (c.isTypeOnly || (!c.name && doarTipuri(c.namedBindings)))) continue
      gasite.push(st.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      if (st.isTypeOnly || (st.exportClause && ts.isNamedExports(st.exportClause) && st.exportClause.elements.length > 0 && st.exportClause.elements.every(e => e.isTypeOnly))) continue
      gasite.push(st.moduleSpecifier.text)
    }
  }
  const dinamice = node => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) gasite.push(node.arguments[0].text)
    ts.forEachChild(node, dinamice)
  }
  dinamice(ast)
  return gasite
}

function rezolva(dela, spec, existente) {
  let baza
  if (spec.startsWith('@/')) baza = spec.slice(2)
  else if (spec.startsWith('.')) baza = path.posix.normalize(path.posix.join(path.posix.dirname(dela), spec))
  else return null
  for (const c of [baza, `${baza}.ts`, `${baza}.tsx`, `${baza}/index.ts`, `${baza}/index.tsx`]) if (existente.has(c)) return c
  return null
}

/** Fișierele pachetului ecranului: app/ (fără teste și Vitrina) și închiderea importurilor lor de valoare în lib/. */
export function fisiereEcran(radacina = repo) {
  const existente = new Set([...globSync('app/**/*.{ts,tsx}', { cwd: radacina }), ...globSync('lib/**/*.{ts,tsx}', { cwd: radacina })].map(normal))
  const coada = [...existente].filter(cale => cale.startsWith('app/') && !exclus(cale))
  const vazute = new Set(coada)
  while (coada.length) {
    const cale = coada.pop()
    for (const spec of importuriValoare(cale, readFileSync(path.join(radacina, cale), 'utf8'))) {
      const tinta = rezolva(cale, spec, existente)
      if (tinta && !vazute.has(tinta) && !exclus(tinta)) { vazute.add(tinta); coada.push(tinta) }
    }
  }
  return vazute
}

/** R8: modulele doar-motor care au ajuns în pachetul ecranului (lanțul de importuri, de la un fișier din app/). */
export function reductorInEcran(radacina = repo) {
  const existente = new Set([...globSync('app/**/*.{ts,tsx}', { cwd: radacina }), ...globSync('lib/**/*.{ts,tsx}', { cwd: radacina })].map(normal))
  const coada = [...existente].filter(cale => cale.startsWith('app/') && !exclus(cale))
  const parinte = new Map(coada.map(cale => [cale, null]))
  while (coada.length) {
    const cale = coada.shift()
    for (const spec of importuriValoare(cale, readFileSync(path.join(radacina, cale), 'utf8'))) {
      const tinta = rezolva(cale, spec, existente)
      if (tinta && !parinte.has(tinta) && !exclus(tinta)) { parinte.set(tinta, cale); coada.push(tinta) }
    }
  }
  return DOAR_MOTOR.filter(cale => parinte.has(cale)).map(cale => {
    const lant = []
    for (let x = cale; x; x = parinte.get(x)) lant.unshift(x)
    return { cale, regula: 'R8', lant }
  })
}

function surseClient(radacina = repo) {
  const ecran = fisiereEcran(radacina)
  const toate = new Set([...globSync('app/**/*.{ts,tsx}', { cwd: radacina }), ...globSync('lib/agent/**/*.{ts,tsx}', { cwd: radacina })].map(normal).filter(cale => !exclus(cale)))
  for (const cale of ecran) toate.add(cale)
  return [...toate].sort().map(cale => ({ cale, ecran: ecran.has(cale) }))
}

/** Cheile noi față de listă (numărate: o cheie de două ori în cod, o dată în listă = una nouă). */
export function abateriNoi(gasite, lista) {
  const ramase = new Map()
  for (const cheie of lista) ramase.set(cheie, (ramase.get(cheie) ?? 0) + 1)
  return gasite.filter(g => {
    const n = ramase.get(g.cheie) ?? 0
    if (n > 0) { ramase.set(g.cheie, n - 1); return false }
    return true
  })
}

function main(argv) {
  const gasite = surseClient().flatMap(({ cale, ecran }) => masoaraVerdictClient(cale, readFileSync(path.join(repo, cale), 'utf8'), { ecran }))
  if (argv.includes('--scrie-lista')) {
    writeFileSync(LISTA, JSON.stringify({ schema: 'codevalanche.disciplina-verdict-motor@1', chei: gasite.map(g => g.cheie).sort() }, null, 1) + '\n')
    console.log(`lista: ${gasite.length} abateri vechi`)
    return 0
  }
  const lista = JSON.parse(readFileSync(LISTA, 'utf8')).chei
  const noi = abateriNoi(gasite, lista)
  for (const g of noi) console.log(`OPRIT ${g.regula} ${g.cale}:${g.rand} ${g.text} -- afișează verdictul motorului (nativeRunStatus, citirea rulării), nu-l decide în client`)
  const reductor = reductorInEcran()
  for (const r of reductor) console.log(`OPRIT R8 ${r.cale} a intrat în pachetul ecranului: ${r.lant.join(' -> ')} -- reductorul rămâne doar în motor; ecranul citește starea motorului`)
  console.log(noi.length ? `verdict-motor: ${noi.length} abateri noi` : `verdict-motor: nicio abatere nouă (${gasite.length} vechi în listă)`)
  if (reductor.length) console.log(`verdict-motor: ${reductor.length} module doar-motor în pachetul ecranului`)
  return noi.length || reductor.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
