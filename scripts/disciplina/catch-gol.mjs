#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { cheiApeluri, comparaPlafon } from './fs-sync-ui.mjs'
import { esteRebazareInainte } from './gard-nou.mjs'

const LISTA = 'scripts/disciplina/garduri/catch-gol.json'
const SCHEMA = 'codevalanche.disciplina-catch-gol@1'
const sursaTs = cale => /\.(?:ts|tsx|mts|cts)$/u.test(cale) && !/\.d\.[cm]?ts$/u.test(cale)
const faraInstructiuni = bloc => bloc.statements.every(node =>
  ts.isEmptyStatement(node) || (ts.isBlock(node) && faraInstructiuni(node)))

function amprenta(node, ast) {
  const stapani = []
  for (let parinte = node.parent; parinte && parinte !== ast; parinte = parinte.parent) {
    if (parinte.name && (ts.isFunctionLike(parinte) || ts.isClassLike(parinte)
      || ts.isVariableDeclaration(parinte) || ts.isPropertyAssignment(parinte))) {
      stapani.unshift([parinte.kind, parinte.name.getText(ast)])
    }
  }
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ast.languageVariant, node.parent.tryBlock.getText(ast))
  const instructiuni = []
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) instructiuni.push(scanner.getTokenText())
  return createHash('sha256').update(JSON.stringify([stapani, instructiuni])).digest('hex').slice(0, 20)
}

export function masoaraCatchuriGoale(cale, text) {
  if (!sursaTs(cale) || !/\bcatch\b/u.test(text)) return []
  // Git blobs and Windows checkouts must agree even for multiline template tokens.
  const ast = ts.createSourceFile(cale, text.replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, true)
  const aparitii = []
  function viziteaza(node) {
    if (ts.isCatchClause(node) && faraInstructiuni(node.block)) {
      const rand = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
      aparitii.push({ cale, rand, cheie: cale + '|' + amprenta(node, ast) })
    }
    ts.forEachChild(node, viziteaza)
  }
  viziteaza(ast)
  return aparitii
}

const git = (repo, args, opt) => execFileSync('git', args, { cwd: repo, maxBuffer: 64 << 20, ...opt })
const cai = text => text.split('\0').filter(Boolean)
const revizie = (repo, ref) => git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { encoding: 'utf8' }).trim()

function laRevizie(repo, rev) {
  const rezultat = spawnSync('git', ['grep', '-l', '-I', '-z', '-F', 'catch', rev], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 })
  if (rezultat.status === 1) return []
  if (rezultat.status !== 0) throw rezultat.error ?? new Error(rezultat.stderr.trim())
  const surse = cai(rezultat.stdout).map(cale => cale.slice(rev.length + 1)).filter(sursaTs)
  if (!surse.length) return []
  const lot = git(repo, ['cat-file', '--batch'], { input: surse.map(cale => rev + ':' + cale + '\n').join('') })
  let offset = 0
  return surse.flatMap(cale => {
    const antet = lot.indexOf(10, offset)
    const marime = / blob (\d+)$/u.exec(lot.toString('ascii', offset, antet))
    if (!marime) throw new Error('Nu se poate citi ' + cale + ' la ' + rev)
    const inceput = antet + 1
    offset = inceput + Number(marime[1]) + 1
    return masoaraCatchuriGoale(cale, lot.toString('utf8', inceput, offset - 1))
  })
}

function registru(text) {
  const lista = JSON.parse(text)
  if (lista.schema !== SCHEMA || !/^[a-f0-9]{40}$/u.test(lista.revizieInitiala)
    || !lista.catchuri || Array.isArray(lista.catchuri) || typeof lista.catchuri !== 'object'
    || !Object.values(lista.catchuri).every(numar => Number.isSafeInteger(numar) && numar > 0)) {
    throw new Error('Lista clauzelor catch moștenite este invalidă')
  }
  return lista
}

function limiteIstorice(repo, baza, initiala) {
  // Every first-parent revision of the list matters. A committed reduction cannot be restored later.
  const istoric = git(repo, ['log', '--first-parent', '--full-history', '--diff-merges=first-parent', '--no-patch', '--format=%H', '--', LISTA],
    { encoding: 'utf8' }).trim().split(/\r?\n/u).filter(Boolean)
  if (baza && !/^0+$/u.test(baza)) {
    const bazaExacta = revizie(repo, baza)
    if (git(repo, ['ls-tree', bazaExacta, '--', LISTA]).length) istoric.push(bazaExacta)
  }
  return [...new Set(istoric)].map(rev => {
    if (!git(repo, ['ls-tree', rev, '--', LISTA]).length) return {}
    const vechi = registru(git(repo, ['show', rev + ':' + LISTA], { encoding: 'utf8' }))
    if (vechi.revizieInitiala !== initiala) {
      if (esteRebazareInainte(repo, vechi.revizieInitiala, initiala)) return null
      throw new Error('Revizia inițială a listei catch a fost schimbată')
    }
    return vechi.catchuri
  }).filter(vechi => vechi !== null)
}

function main(argv) {
  const opt = nume => argv.includes(nume) ? argv[argv.indexOf(nume) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    const commit = revizie(repo, initiala)
    console.log(JSON.stringify({ schema: SCHEMA, revizieInitiala: commit, catchuri: cheiApeluri(laRevizie(repo, commit)) }, null, 1))
    return 0
  }
  const lista = registru(readFileSync(path.join(repo, LISTA), 'utf8'))
  const fisiere = cai(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }))
  const aparitii = [...new Set(fisiere)].filter(cale => sursaTs(cale) && existsSync(path.join(repo, cale)))
    .flatMap(cale => masoaraCatchuriGoale(cale, readFileSync(path.join(repo, cale), 'utf8')))
  const { noi } = comparaPlafon(aparitii, lista.catchuri)
  const reduse = comparaPlafon([], lista.catchuri, cheiApeluri(aparitii)).ridicate
  const ridicate = new Set(limiteIstorice(repo, opt('--fata-de'), lista.revizieInitiala)
    .flatMap(vechi => comparaPlafon([], lista.catchuri, vechi).ridicate))
  for (const { cale, rand } of noi) console.error('OPRIT: catch gol nou în ' + cale + ':' + rand + '.')
  for (const cheie of [...ridicate]) console.error('OPRIT: plafonul clauzei catch a fost ridicat: ' + cheie + '.')
  for (const cheie of reduse) console.error('OPRIT: scade lista pentru clauza catch eliminată: ' + cheie + '.')
  console.log('Clauze catch goale: ' + aparitii.length + ' apariții, ' + noi.length + ' noi, ' + ridicate.size + ' plafoane ridicate, ' + reduse.length + ' intrări de scăzut.')
  return noi.length || ridicate.size || reduse.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) { console.error('OPRIT: verificarea clauzelor catch a eșuat: ' + error.message.split('\n')[0]); process.exitCode = 1 }
}
