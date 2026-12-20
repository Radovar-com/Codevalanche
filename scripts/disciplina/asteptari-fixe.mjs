#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { cheiApeluri, comparaPlafon } from './fs-sync-ui.mjs'
import { esteRebazareInainte } from './gard-nou.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'

const LISTA = 'scripts/disciplina/garduri/asteptari-fixe.json'
const TEST = /(?:^|\/)(?:test|tests|__tests__|teste)\/|[._-](?:test|tests|spec)\.[^.]+$|(?:^|\/)tests\.rs$/u
const JS = /\.[cm]?[jt]sx?$/u
const CANDIDAT = 'waitForTimeout|setTimeout|sleep'
const sursa = cale => !/(?:^|\/)(?:generated|node_modules|vendor)\//u.test(cale)
  && (cale.endsWith('.rs') || (JS.test(cale) && TEST.test(cale) && !/\.d\.[cm]?ts$/u.test(cale)))

function amprenta(cale, rand, metoda, argumente) {
  const hash = createHash('sha256').update(JSON.stringify(argumente)).digest('hex').slice(0, 20)
  return { cale, rand, metoda, cheie: [cale, metoda, hash].join('|') }
}

function traducereJs(text) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text)
  const tokens = []
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) tokens.push(scanner.getTokenText())
  return tokens
}

function numeJs(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
  return ''
}

function promisiuniTemporizate(ast) {
  const functii = new Set(), module = new Set()
  const tip = nume => /^(?:node:)?timers\/promises$/u.test(nume)
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && tip(statement.moduleSpecifier.text)) {
      const clause = statement.importClause
      if (clause?.isTypeOnly) continue
      if (clause?.name) module.add(clause.name.text)
      const bindings = clause?.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) module.add(bindings.name.text)
      if (bindings && ts.isNamedImports(bindings)) for (const entry of bindings.elements) {
        if (!entry.isTypeOnly && (entry.propertyName ?? entry.name).text === 'setTimeout') functii.add(entry.name.text)
      }
    }
    if (ts.isVariableStatement(statement)) for (const entry of statement.declarationList.declarations) {
      const init = entry.initializer
      if (!init || !ts.isCallExpression(init) || numeJs(init.expression) !== 'require'
        || !init.arguments[0] || !ts.isStringLiteralLike(init.arguments[0]) || !tip(init.arguments[0].text)) continue
      if (ts.isIdentifier(entry.name)) module.add(entry.name.text)
      if (ts.isObjectBindingPattern(entry.name)) for (const binding of entry.name.elements) {
        if (ts.isIdentifier(binding.name) && (binding.propertyName ?? binding.name).getText(ast) === 'setTimeout') functii.add(binding.name.text)
      }
    }
  }
  return { functii, module }
}

function rezolvaPromisiune(node, callback) {
  if (!callback) return false
  let parent = node.parent
  while (parent && !(ts.isNewExpression(parent) && numeJs(parent.expression) === 'Promise')) parent = parent.parent
  const executor = parent?.arguments?.[0]
  if (!executor || !(ts.isArrowFunction(executor) || ts.isFunctionExpression(executor))) return false
  const resolver = executor.parameters[0]?.name
  if (!resolver || !ts.isIdentifier(resolver)) return false
  if (ts.isIdentifier(callback)) return callback.text === resolver.text
  const cheama = child => (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === resolver.text)
    || Boolean(ts.forEachChild(child, next => cheama(next) || undefined))
  return (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && cheama(callback.body)
}

function ceasFals(statement, ast, anterior) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return anterior
  const call = statement.expression
  const id = call.expression.getText(ast).replace(/\s+/gu, '')
  if (/^(?:vi|jest)\.useRealTimers$|(?:^|\.)mock\.timers\.reset$/u.test(id)) return false
  const nodeMock = /(?:^|\.)mock\.timers\.enable$/u.test(id)
  if (!nodeMock && !/^(?:vi|jest|sinon)\.useFakeTimers$/u.test(id)) return anterior
  const options = call.arguments[0]
  if (!options) return true
  if (!ts.isObjectLiteralExpression(options)) return anterior
  const prop = nume => options.properties.find(entry => ts.isPropertyAssignment(entry) && numeJs(entry.name) === nume)
  const areTemporizator = entry => ts.isArrayLiteralExpression(entry.initializer)
    && entry.initializer.elements.some(value => ts.isStringLiteralLike(value) && value.text === 'setTimeout')
  const apis = prop(nodeMock ? 'apis' : 'toFake')
  const exceptii = prop('doNotFake')
  return (!apis || areTemporizator(apis)) && (!exceptii || (ts.isArrayLiteralExpression(exceptii.initializer) && !areTemporizator(exceptii)))
}

function scaneazaJs(cale, text) {
  const ast = ts.createSourceFile(cale, text, ts.ScriptTarget.Latest, true)
  const { functii, module } = promisiuniTemporizate(ast)
  const apeluri = []
  function viziteaza(node, fals) {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      for (const statement of node.statements) {
        viziteaza(statement, fals)
        fals = ceasFals(statement, ast, fals)
      }
      return
    }
    if (ts.isCallExpression(node)) {
      const metoda = numeJs(node.expression)
      const receiver = node.expression.expression
      const temporizator = ts.isIdentifier(node.expression) ? functii.has(metoda)
        : metoda === 'setTimeout' && receiver && ts.isIdentifier(receiver) && module.has(receiver.text)
      const rezolvare = !fals && metoda === 'setTimeout' && rezolvaPromisiune(node, node.arguments[0])
      if (metoda === 'waitForTimeout' || (!fals && temporizator) || rezolvare) {
        const rand = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
        const durata = node.arguments[rezolvare && !temporizator ? 1 : 0]
        apeluri.push(amprenta(cale, rand, metoda === 'waitForTimeout' ? metoda : 'setTimeout', traducereJs(durata?.getText(ast) ?? '')))
      }
    }
    ts.forEachChild(node, child => viziteaza(child, fals))
  }
  viziteaza(ast, false)
  return apeluri
}

function inchide(cod, deschidere, stanga, dreapta) {
  let nivel = 1
  for (let i = deschidere + 1; i < cod.length; i++) {
    if (cod[i] === stanga) nivel++
    if (cod[i] === dreapta && --nivel === 0) return i
  }
  return cod.length
}

function scaneazaRust(cale, text) {
  const tokens = tokenuriRust(text), cod = tokens.map(token => token.text), apeluri = []
  const thread = new Set(['thread']), sleep = new Set()
  for (const [, modul, nume] of cod.join(' ').matchAll(/\buse std :: thread (?:as (\w+)|:: (?:\{ )?sleep(?: as (\w+))?)/gu)) {
    if (modul) thread.add(modul)
    else sleep.add(nume ?? 'sleep')
  }
  let testPanaLa = TEST.test(cale) ? Infinity : -1
  for (let i = 0; i < cod.length; i++) {
    if (i >= testPanaLa && cod[i] === '#' && cod[i + 1] === '[') {
      const capat = inchide(cod, i + 1, '[', ']')
      const atribut = cod.slice(i + 2, capat).join('')
      if (/^(?:cfg\(test\)|(?:\w+::)?test(?:\(.*\))?)$/u.test(atribut)) {
        let bloc = capat + 1
        while (bloc < cod.length && !['{', ';'].includes(cod[bloc])) bloc++
        if (cod[bloc] === '{') testPanaLa = inchide(cod, bloc, '{', '}')
      }
      i = capat
      continue
    }
    if (i >= testPanaLa || cod[i + 1] !== '(') continue
    const apel = cod[i - 1] === '::' ? cod[i] === 'sleep' && thread.has(cod[i - 2])
      : cod[i - 1] !== '.' && sleep.has(cod[i])
    if (!apel) continue
    const rand = text.slice(0, tokens[i].inceput).split('\n').length
    apeluri.push(amprenta(cale, rand, 'thread::sleep', cod.slice(i + 2, inchide(cod, i + 1, '(', ')'))))
  }
  return apeluri
}

export function masoaraAsteptariFixe(cale, text) {
  if (!sursa(cale) || !/\b(?:waitForTimeout|setTimeout|sleep)\b/u.test(text)) return []
  return cale.endsWith('.rs') ? scaneazaRust(cale, text) : scaneazaJs(cale, text)
}

const git = (repo, args, opt = {}) => execFileSync('git', args, { cwd: repo, maxBuffer: 64 << 20, ...opt })
const splitCai = text => text.split('\0').filter(Boolean).filter(sursa)
const citeste = (repo, cale) => readFileSync(path.join(repo, cale), 'utf8')
const revizie = (repo, ref) => git(repo, ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' }).trim()

function cautaLaRevizie(repo, rev) {
  const r = spawnSync('git', ['grep', '-l', '-I', '-z', '-E', CANDIDAT, rev], { cwd: repo, maxBuffer: 64 << 20, encoding: 'utf8' })
  if (r.status === 1) return []
  if (r.status !== 0) throw r.error ?? new Error(r.stderr.trim())
  const cai = splitCai(r.stdout.split('\0').map(cale => cale.slice(rev.length + 1)).join('\0'))
  const lot = git(repo, ['cat-file', '--batch'], { input: cai.map(cale => rev + ':' + cale + '\n').join('') })
  let offset = 0
  return cai.flatMap(cale => {
    const antet = lot.indexOf(10, offset)
    const m = / blob (\d+)$/u.exec(lot.toString('ascii', offset, antet))
    if (!m) throw new Error('Fișierul nu poate fi citit la revizia dată: ' + cale)
    const corp = antet + 1
    offset = corp + Number(m[1]) + 1
    return masoaraAsteptariFixe(cale, lot.toString('utf8', corp, offset - 1))
  })
}

function main(argv) {
  const opt = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    const commit = revizie(repo, initiala)
    const apeluri = cautaLaRevizie(repo, commit)
    console.log(JSON.stringify({ despre: 'Așteptări fixe moștenite pe fișier, apel și durata lui. Lista poate doar să scadă.',
      revizieInitiala: commit, apeluri: cheiApeluri(apeluri) }, null, 1))
    return 0
  }
  const document = JSON.parse(citeste(repo, LISTA))
  const lista = document.apeluri
  if (!lista || Array.isArray(lista) || typeof lista !== 'object'
    || !Object.values(lista).every(cate => Number.isSafeInteger(cate) && cate > 0)) throw new Error('lista moștenită are numărători invalide')
  const cai = splitCai(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }))
  const apeluri = [...new Set(cai)].filter(cale => existsSync(path.join(repo, cale)))
    .flatMap(cale => masoaraAsteptariFixe(cale, citeste(repo, cale)))
  const baze = ['HEAD', 'HEAD^']
  const primaLista = git(repo, ['log', '--first-parent', '--full-history', '--diff-merges=first-parent', '--diff-filter=A', '--no-patch',
    '--format=%H', '--', LISTA], { encoding: 'utf8' }).trim().split(/\r?\n/u).at(-1)
  if (primaLista) baze.push(primaLista)
  const baza = opt('--fata-de')
  if (baza && !/^0+$/u.test(baza)) baze.push(revizie(repo, baza))
  const ridicate = new Set()
  for (const sursa of new Set(baze)) {
    const r = spawnSync('git', ['show', sursa + ':' + LISTA], { cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20 })
    if (r.status === 128 && sursa !== primaLista) continue
    if (r.status !== 0) throw r.error ?? new Error(r.stderr.trim())
    const veche = JSON.parse(r.stdout)
    // O listă pornită din nou de la o stare livrată (--lista-initiala-de-la) nu mai e judecată după versiunile dinaintea ei.
    if (esteRebazareInainte(repo, veche.revizieInitiala, document.revizieInitiala)) continue
    for (const cheie of comparaPlafon([], lista, veche.apeluri).ridicate) ridicate.add(cheie)
  }
  const { noi } = comparaPlafon(apeluri, lista)
  for (const { cale, rand, metoda } of noi) console.error('OPRIT: așteptare fixă nouă în ' + cale + ':' + rand + ' (' + metoda + ').')
  for (const cheie of [...ridicate]) console.error('OPRIT: plafonul așteptărilor fixe a fost ridicat: ' + cheie + '.')
  console.log('Așteptări fixe: ' + apeluri.length + ' apariții, ' + noi.length + ' noi, ' + ridicate.size + ' plafoane ridicate.')
  return noi.length || ridicate.size ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) { console.error('OPRIT: verificarea așteptărilor fixe a eșuat: ' + error.message.split('\n')[0]); process.exitCode = 1 }
}
