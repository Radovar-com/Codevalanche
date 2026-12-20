#!/usr/bin/env node
// Oprește apelurile sincrone noi la node:fs în modulele pe care le poate încărca
// interfața sau pornirea. Lista păstrează numai apelurile deja existente.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const aici = path.dirname(fileURLToPath(import.meta.url))
const LISTA = 'scripts/disciplina/garduri/fs-sync-ui.json'
// Coordonatorul, 5 dec 2026: app/studio/page.tsx rămâne cum e (doar pe serverul Next din dev / profilul full,
// nelivrat); apelurile din listă sunt datorie moștenită a zonei C (lacăte, lease-uri, registre, ușile de scriere).
export const PROPRIETAR_LISTA = 'C'
export const DESPRE_LISTA = 'Datorie moștenită, proprietar C: apeluri node:fs *Sync atinse doar din paginile randate de serverul Next (dev / profilul full, nelivrate); app/studio/page.tsx rămâne așa prin decizia Coordonatorului din 5 dec 2026. Pe interfața livrată: 0, fără listă. Lista poate doar să scadă.'
const SUFIXE = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const PORNIRE = new Set([
  'next.config.mjs',
  'desktop/studio-static/next.config.mjs',
  // Aliasul webpack zod$ al rendererului static.
  'desktop/studio-static/components/staticStudioZodRuntime.ts',
  'app/browser-remote/browserEntry.tsx',
  'web-remote/browserEntry.tsx',
  // Scripturile injectate de shell la pornire sau înainte de primul ecran.
  'desktop/src-tauri/src/desktop-host-bridge.js',
  'desktop/src-tauri/src/proxy/bootstrap_handoff.js',
  'desktop/src-tauri/src/playlist_mode/initialization.js',
  'desktop/src-tauri/shell-assets/studio-skeleton-controls.js',
])
const ECRAN_NEXT = /^(?:desktop\/studio-static\/)?app\/(?:.*\/)?(?:page|layout|template|default|loading|error|global-error|not-found)\.[cm]?[jt]sx?$/u
const PORNIRE_NEXT = /^(?:desktop\/studio-static\/)?(?:src\/)?instrumentation(?:-client)?\.[cm]?[jt]sx?$/u
const sursa = cale => /\.[cm]?[jt]sx?$/u.test(cale) && !/\.d\.[cm]?ts$/u.test(cale)
  && !/^(?:tests?|teste|audit)\//u.test(cale) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(cale)

function rezolva(cale, importat, fisiere) {
  const baza = importat.startsWith('@/') ? importat.slice(2)
    : importat.startsWith('.') ? path.posix.join(path.posix.dirname(cale), importat) : null
  if (!baza) return undefined
  const exact = fisiere.has(baza) ? baza : undefined
  const inlocuitori = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }
  const ext = path.posix.extname(baza)
  const stem = inlocuitori[ext] ? baza.slice(0, -ext.length) : baza
  return exact ?? (inlocuitori[ext] ?? SUFIXE).map(s => stem + s).find(f => fisiere.has(f))
    ?? SUFIXE.map(s => baza + '/index' + s).find(f => fisiere.has(f))
}

const nume = node => node && (ts.isStringLiteralLike(node) || ts.isIdentifier(node)) ? node.text : undefined
const dinText = node => node && ts.isStringLiteralLike(node) ? node.text : undefined
const cuValoare = clause => !clause?.isTypeOnly
  && !(clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
    && clause.namedBindings.elements.length && clause.namedBindings.elements.every(e => e.isTypeOnly))

function originePachet(spec) {
  if (spec === 'fs' || spec === 'node:fs') return { fel: 'fs' }
  if (spec === 'fs/promises' || spec === 'node:fs/promises') return { fel: 'fs-promises' }
  if (spec === 'module' || spec === 'node:module') return { fel: 'module' }
  return undefined
}
function proprietate(baza, cheie) {
  if (cheie === 'default') return baza
  if (!cheie) return undefined
  if (baza?.fel === 'fs' && cheie.endsWith('Sync')) return { fel: 'sync', metoda: cheie }
  if (baza?.fel === 'fs' && cheie === 'promises') return { fel: 'fs-promises' }
  if (baza?.fel === 'fs' || baza?.fel === 'fs-promises') return { fel: 'fs-api', metoda: cheie }
  if (baza?.fel === 'fs-handle') return { fel: 'fs-method', metoda: cheie }
  if (baza?.fel === 'module' && cheie === 'createRequire') return { fel: 'createRequire' }
  return undefined
}

// Verificatorul leagă aliasurile la declarația lor lexicală din același modul.
// Un parametru care ascunde un import și un obiect oarecare numit fs nu contează.
function leaga(fisier) {
  let checker
  function declaratie(node) {
    if (!checker) {
      const options = { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest }
      const host = ts.createCompilerHost(options)
      host.getSourceFile = cale => cale === fisier.fileName ? fisier : undefined
      checker = ts.createProgram([fisier.fileName], options, host).getTypeChecker()
    }
    return checker.getSymbolAtLocation(node)?.declarations?.[0]
  }

  function cereNativ(expr) {
    if (expr && ts.isIdentifier(expr) && expr.text === 'require' && !declaratie(expr)) return true
    if (expr && ts.isPropertyAccessExpression(expr) && expr.name.text === 'require'
      && ts.isIdentifier(expr.expression) && expr.expression.text === 'module' && !declaratie(expr.expression)) return true
    return false
  }

  function origine(expr, vazute = new Set()) {
    if (!expr || vazute.has(expr)) return undefined
    vazute.add(expr)
    if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr)
      || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)
      || ts.isTypeAssertionExpression(expr) || ts.isNonNullExpression(expr)) return origine(expr.expression, vazute)
    if (ts.isPropertyAccessExpression(expr)) {
      return cereNativ(expr) ? { fel: 'require' } : proprietate(origine(expr.expression, vazute), expr.name.text)
    }
    if (ts.isElementAccessExpression(expr)) return proprietate(origine(expr.expression, vazute), dinText(expr.argumentExpression))
    if (ts.isCallExpression(expr)) {
      const apelat = origine(expr.expression, vazute)
      if (expr.expression.kind === ts.SyntaxKind.ImportKeyword || cereNativ(expr.expression) || apelat?.fel === 'require') {
        return originePachet(dinText(expr.arguments[0]))
      }
      if (apelat?.fel === 'createRequire') return { fel: 'require' }
      if (apelat?.fel === 'fs-api' && apelat.metoda === 'open') return { fel: 'fs-handle' }
      return undefined
    }
    if (!ts.isIdentifier(expr)) return undefined
    const decl = declaratie(expr)
    if (!decl) return expr.text === 'require' ? { fel: 'require' } : undefined
    if (vazute.has(decl)) return undefined
    vazute.add(decl)
    if (ts.isImportSpecifier(decl)) {
      const clause = decl.parent.parent
      return decl.isTypeOnly || clause.isTypeOnly ? undefined
        : proprietate(originePachet(dinText(clause.parent.moduleSpecifier)), nume(decl.propertyName ?? decl.name))
    }
    if (ts.isNamespaceImport(decl) || ts.isImportClause(decl)) {
      const clause = ts.isImportClause(decl) ? decl : decl.parent
      return clause.isTypeOnly ? undefined : originePachet(dinText(clause.parent.moduleSpecifier))
    }
    if (ts.isImportEqualsDeclaration(decl) && ts.isExternalModuleReference(decl.moduleReference)) {
      return decl.isTypeOnly ? undefined : originePachet(dinText(decl.moduleReference.expression))
    }
    if (ts.isVariableDeclaration(decl)) return origine(decl.initializer, vazute)
    if (ts.isBindingElement(decl) && !decl.dotDotDotToken && ts.isObjectBindingPattern(decl.parent)) {
      return proprietate(origine(decl.parent.parent.initializer, vazute), nume(decl.propertyName ?? decl.name))
    }
    return undefined
  }

  return { cere: expr => cereNativ(expr) || origine(expr)?.fel === 'require', origine }
}

const printer = ts.createPrinter({ removeComments: true })
function amprenta(apel, fisier) {
  const argumente = apel.arguments.map(arg => printer.printNode(ts.EmitHint.Expression, arg, fisier))
  return createHash('sha256').update(JSON.stringify(argumente)).digest('hex').slice(0, 20)
}

const SCRIERI = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream',
  'write', 'writeSync', 'writev', 'writevSync', 'truncate', 'truncateSync', 'ftruncate', 'ftruncateSync',
  'copyFile', 'copyFileSync', 'cp', 'cpSync', 'rename', 'renameSync',
])

/** Direct file operations on node:fs, node:fs/promises, and their handles. */
// Execuția 36: un mod numeric făcut doar din indicatori de citire (O_RDONLY | O_NOFOLLOW ...)
// deschide fișierul fără drept de scriere; nu e o scriere directă.
const CITIRE = /^O_(?:RDONLY|NOFOLLOW|NONBLOCK|CLOEXEC|DIRECTORY|NOATIME|NOCTTY|SYMLINK)$/u
function doarCitire(mod) {
  let citire = false
  const viziteaza = nod => {
    if (ts.isParenthesizedExpression(nod)) return viziteaza(nod.expression)
    if (ts.isBinaryExpression(nod)) {
      const op = nod.operatorToken.kind
      return (op === ts.SyntaxKind.BarToken || op === ts.SyntaxKind.QuestionQuestionToken)
        && viziteaza(nod.left) && viziteaza(nod.right)
    }
    if (ts.isNumericLiteral(nod)) return Number(nod.text) === 0
    const nume = ts.isPropertyAccessExpression(nod) ? nod.name.text : ts.isIdentifier(nod) ? nod.text : undefined
    if (nume && CITIRE.test(nume)) { if (nume === 'O_RDONLY') citire = true; return true }
    return false
  }
  return viziteaza(mod) && citire
}

export function scaneazaScrieriNode(cale, text) {
  if (!/\b(?:node:fs|fs(?:\/promises)?)\b/u.test(text)) return []
  const fisier = ts.createSourceFile(cale, text, ts.ScriptTarget.Latest, true)
  const { origine } = leaga(fisier)
  const apeluri = []
  function viziteaza(node) {
    if (ts.isCallExpression(node) && node.arguments.length) {
      const api = origine(node.expression)
      if (api && ['sync', 'fs-api', 'fs-method'].includes(api.fel)) {
        const { metoda } = api
        const mod = node.arguments[1]
        const deschidePentruScriere = ['open', 'openSync'].includes(metoda) && mod
          && (!ts.isStringLiteralLike(mod) || /[wa+]/u.test(mod.text)) && !doarCitire(mod)
        if (SCRIERI.has(metoda) || deschidePentruScriere) {
          const rand = fisier.getLineAndCharacterOfPosition(node.getStart(fisier)).line + 1
          apeluri.push({ cale, rand, metoda, cheie: [cale, metoda, amprenta(node, fisier)].join('|') })
        }
      }
    }
    ts.forEachChild(node, viziteaza)
  }
  viziteaza(fisier)
  return apeluri
}

/** Intrările interfeței livrate: paginile exportului static (singurele ecrane din instalatorul
 * nativ) și scripturile de pornire. Paginile Next randate pe server rulează doar în `npm run dev`
 * și în profilul `full`, pe care nicio livrare nu îl mai construiește. */
export const intrareLivrata = cale => PORNIRE.has(cale)
  || ((ECRAN_NEXT.test(cale) || PORNIRE_NEXT.test(cale)) && cale.startsWith('desktop/studio-static/'))

/** Graful pornește din intrări reale, apoi urmărește numai importuri de execuție. */
export function scaneazaFisiere(cai, citeste, intrare = cale => PORNIRE.has(cale) || ECRAN_NEXT.test(cale) || PORNIRE_NEXT.test(cale)) {
  const fisiere = new Set(cai.filter(sursa))
  const urmeaza = new Set([...fisiere].filter(intrare))
  const apeluri = []
  for (const cale of urmeaza) {
    const text = citeste(cale)
    const fisier = ts.createSourceFile(cale, text, ts.ScriptTarget.Latest, true)
    const { cere, origine } = leaga(fisier)
    const poateApelaSync = /\b[A-Za-z_$][\w$]*Sync\b/u.test(text)
    function importa(spec) {
      const local = typeof spec === 'string' ? rezolva(cale, spec, fisiere) : undefined
      if (local) urmeaza.add(local)
    }
    function viziteaza(node) {
      if (ts.isImportDeclaration(node) && cuValoare(node.importClause)) importa(dinText(node.moduleSpecifier))
      if (ts.isExportDeclaration(node) && !node.isTypeOnly
        && !(node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length
          && node.exportClause.elements.every(e => e.isTypeOnly))) importa(dinText(node.moduleSpecifier))
      if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly
        && ts.isExternalModuleReference(node.moduleReference)) importa(dinText(node.moduleReference.expression))
      if (ts.isCallExpression(node)) {
        const spec = dinText(node.arguments[0])
        if (spec && /^(?:@\/|\.)/u.test(spec)
          && (node.expression.kind === ts.SyntaxKind.ImportKeyword || cere(node.expression))) importa(spec)
        if (poateApelaSync) {
          const api = origine(node.expression)
          if (api?.fel === 'sync') {
            const rand = fisier.getLineAndCharacterOfPosition(node.getStart(fisier)).line + 1
            apeluri.push({ cale, rand, metoda: api.metoda, cheie: [cale, api.metoda, amprenta(node, fisier)].join('|') })
          }
        }
      }
      ts.forEachChild(node, viziteaza)
    }
    viziteaza(fisier)
  }
  return apeluri
}

export function cheiApeluri(apeluri) {
  const contor = new Map()
  for (const { cheie } of apeluri) contor.set(cheie, (contor.get(cheie) ?? 0) + 1)
  return Object.fromEntries([...contor].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

export function comparaPlafon(apeluri, lista, veche = lista) {
  const ramase = new Map(Object.entries(lista))
  const noi = apeluri.filter(({ cheie }) => {
    const plafon = ramase.get(cheie) ?? 0
    ramase.set(cheie, plafon - 1)
    return plafon <= 0
  })
  const ridicate = Object.keys(lista).filter(cheie => lista[cheie] > (veche[cheie] ?? 0))
  return { noi, ridicate }
}

const git = (repo, argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20 })
const listaDin = text => JSON.parse(text).apeluri

function main(argv) {
  const opt = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? path.join(aici, '../..'))
  const fisierLista = path.join(repo, LISTA)
  const cai = git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean)
    .filter(cale => sursa(cale) && existsSync(path.join(repo, cale)))
  const apeluri = scaneazaFisiere(cai, cale => readFileSync(path.join(repo, cale), 'utf8'))
  const existaLista = existsSync(fisierLista)
  const lista = existaLista ? listaDin(readFileSync(fisierLista, 'utf8')) : null
  if (!lista && !argv.includes('--scrie')) throw new Error('lipsește lista apelurilor sincrone moștenite')
  let veche = lista
  const baza = opt('--fata-de')
  if (baza && !/^0+$/u.test(baza) && git(repo, ['ls-tree', baza, '--', LISTA]).trim()) {
    veche = listaDin(git(repo, ['show', baza + ':' + LISTA]))
  }
  // P20 (5 dec 2026): pe drumul interfeței livrate nu e admis niciun apel sincron, fără listă.
  const livrate = scaneazaFisiere(cai, cale => readFileSync(path.join(repo, cale), 'utf8'), intrareLivrata)
  for (const { cale, rand, metoda } of livrate) console.error('OPRIT: acces sincron la fișiere pe drumul interfeței livrate (fără excepții): ' + cale + ':' + rand + ' (' + metoda + ').')
  if (livrate.length) return 1
  const chei = cheiApeluri(apeluri)
  const { noi, ridicate } = comparaPlafon(apeluri, lista ?? chei, veche ?? chei)
  for (const { cale, rand, metoda } of noi) console.error('OPRIT: acces sincron nou la fișiere pe drumul UI/pornire: ' + cale + ':' + rand + ' (' + metoda + ').')
  for (const cheie of ridicate) console.error('OPRIT: plafonul de acces sincron la fișiere a fost ridicat: ' + cheie + '.')
  if (noi.length || ridicate.length) return 1
  if (argv.includes('--scrie')) {
    writeFileSync(fisierLista, JSON.stringify({
      despre: DESPRE_LISTA,
      proprietar: PROPRIETAR_LISTA,
      apeluri: chei,
    }, null, 1) + '\n')
  }
  console.log('Acces sincron UI/pornire: 0 pe interfața livrată; ' + apeluri.length + ' apeluri moștenite pe paginile randate de serverul Next (dev / profilul full), niciunul nou.')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (eroare) { console.error('OPRIT: gardul de acces sincron la fișiere: ' + eroare.message); process.exitCode = 1 }
}
