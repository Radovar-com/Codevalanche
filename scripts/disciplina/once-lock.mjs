#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cheiApeluri, comparaPlafon } from './fs-sync-ui.mjs'
import { esteRebazareInainte } from './gard-nou.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'

const LISTA = 'scripts/disciplina/garduri/once-lock.json'
const SCHEMA = 'codevalanche.disciplina-once-lock@1'
const sursa = cale => /^desktop\/.*\.rs$/u.test(cale)
  && !/(?:^|\/)(?:tests|benches|examples|fixtures|vendor|target)\//u.test(cale.split('/src/')[0])
const numeRust = sir => /^[A-Za-z_]\w*$/u.test(sir ?? '')
const proprietari = new Set(['fn', 'mod', 'impl', 'trait'])
const inchideri = new Map([[')', '('], [']', '['], ['}', '{']])

function grupe(cod) {
  const perechi = new Map(), deschise = []
  for (const [index, token] of cod.entries()) {
    if (token === '(' || token === '[' || token === '{') deschise.push(index)
    if (inchideri.has(token) && cod[deschise.at(-1)] === inchideri.get(token)) perechi.set(deschise.pop(), index)
  }
  return perechi
}

const indiceNume = (cod, i) => cod[i] === 'r' && cod[i + 1] === '#' ? i + 2 : i

function sfarsitDeclaratie(cod, perechi, start, corp) {
  for (let i = start; i < cod.length; i++) {
    if (cod[i] === ';' || (corp && cod[i] === '{')) return i
    i = perechi.get(i) ?? i
  }
  return cod.length
}

function cereTest(cod, perechi, i) {
  if (cod[i] === 'test') return cod[i + 1] === ',' || cod[i + 1] === ')'
  if (!['all', 'any'].includes(cod[i]) || cod[i + 1] !== '(') return false
  const capat = perechi.get(i + 1)
  const conditii = []
  for (let j = i + 2; j < capat; j++) {
    conditii.push(cereTest(cod, perechi, j))
    while (j < capat && cod[j] !== ',') j = (perechi.get(j) ?? j) + 1
  }
  return cod[i] === 'all' ? conditii.some(Boolean) : conditii.length > 0 && conditii.every(Boolean)
}

function ultimulTokenAlTestului(cod, perechi, start) {
  let i = start
  while (cod[i] === '#' || ['pub', 'unsafe', 'async', 'extern', 'const'].includes(cod[i])) {
    if (cod[i] === '#') i = (perechi.get(i + 1) ?? i) + 1
    else if (cod[i] === 'pub' && cod[i + 1] === '(') i = (perechi.get(i + 1) ?? i) + 1
    else if (cod[i] === 'extern' && cod[i + 1]?.startsWith('"')) i += 2
    else if (cod[i] === 'const' && cod[i + 1] !== 'fn') break
    else i++
  }
  const areCorp = proprietari.has(cod[i]) || ['struct', 'enum', 'union', '{'].includes(cod[i])
  const capat = sfarsitDeclaratie(cod, perechi, i, areCorp)
  return perechi.get(capat) ?? capat
}

function aliasuriOnceLock(cod, perechi) {
  const aliasuri = new Set(['OnceLock']), tipuri = []
  for (const [i, token] of cod.entries()) {
    if (token === 'use') {
      const capat = sfarsitDeclaratie(cod, perechi, i + 1, false)
      for (let j = i + 1; j < capat - 2; j++) {
        if (cod[j] === 'OnceLock' && cod[j + 1] === 'as' && numeRust(cod[j + 2])) aliasuri.add(cod[j + 2])
      }
    }
    if (token === 'type' && numeRust(cod[i + 1])) {
      const capat = sfarsitDeclaratie(cod, perechi, i + 2, false)
      const egal = cod.indexOf('=', i + 2)
      if (egal >= 0 && egal < capat) tipuri.push([cod[i + 1], cod.slice(egal + 1, capat)])
    }
  }
  let precedent
  do {
    precedent = aliasuri.size
    for (const [nume, tip] of tipuri) if (tip.some(token => aliasuri.has(token))) aliasuri.add(nume)
  } while (precedent !== aliasuri.size)
  return aliasuri
}

export function masoaraOnceLock(cale, text) {
  if (!sursa(cale) || !/\bOnceLock\b/u.test(text)) return []
  const tokens = tokenuriRust(text), cod = tokens.map(token => token.text)
  const perechi = grupe(cod), aliasuri = aliasuriOnceLock(cod, perechi)
  const corpuri = new Map(), domenii = [], gasite = []
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#') {
      const intern = cod[i + 1] === '!'
      const inceput = i + (intern ? 2 : 1), sfarsit = perechi.get(inceput)
      if (cod[inceput] !== '[' || sfarsit === undefined) continue
      const atribut = cod.slice(inceput + 1, sfarsit).join('')
      const doarTest = (cod[inceput + 1] === 'cfg' && cod[inceput + 2] === '(' && cereTest(cod, perechi, inceput + 3))
        || /^(?:test|tokio::test(?:\(.*\))?)$/u.test(atribut)
      i = sfarsit
      if (doarTest) {
        if (intern && !domenii.length) break
        i = intern ? domenii.at(-1).sfarsit - 1 : ultimulTokenAlTestului(cod, perechi, i + 1)
      }
      continue
    }
    if (proprietari.has(cod[i]) && (cod[i] === 'impl' || numeRust(cod[i + 1]))) {
      const corp = sfarsitDeclaratie(cod, perechi, i + 1, true)
      if (cod[corp] === '{' && !corpuri.has(corp)) {
        const nume = cod[i] === 'impl' ? cod.slice(i + 1, corp).join(' ') : cod[indiceNume(cod, i + 1)]
        corpuri.set(corp, cod[i] + ' ' + nume)
      }
    }
    if (cod[i] === '{') domenii.push({ proprietar: corpuri.get(i), sfarsit: perechi.get(i) })
    if (cod[i] === '}') domenii.pop()
    if (cod[i] !== 'static' || cod[i - 1] === "'") continue
    const declaratie = indiceNume(cod, i + 1 + Number(cod[i + 1] === 'mut'))
    const nume = cod[declaratie]
    if (!numeRust(nume) || cod[declaratie + 1] !== ':') continue
    const inceput = declaratie + 2
    let capat = inceput
    while (capat < cod.length && cod[capat] !== '=' && cod[capat] !== ';') capat++
    if (!cod.slice(inceput, capat).some(token => aliasuri.has(token))) continue
    const proprietar = domenii.map(cadru => cadru.proprietar).filter(Boolean).join('::')
    const rand = text.slice(0, tokens[i].inceput).split('\n').length
    gasite.push({ cale, rand, nume, cheie: [cale, proprietar, nume].join('|') })
  }
  return gasite
}

const git = (repo, args, opt) => execFileSync('git', args, { cwd: repo, maxBuffer: 64 << 20, ...opt })
const cai = text => text.split('\0').filter(Boolean)
const revizie = (repo, ref) => git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { encoding: 'utf8' }).trim()

function laRevizie(repo, rev) {
  const r = spawnSync('git', ['grep', '-l', '-I', '-z', '-F', 'OnceLock', rev, '--', 'desktop'], { cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20 })
  if (r.status === 1) return []
  if (r.status !== 0) throw r.error ?? new Error(r.stderr.trim())
  return cai(r.stdout).map(cale => cale.slice(rev.length + 1)).filter(sursa)
    .flatMap(cale => masoaraOnceLock(cale, git(repo, ['show', rev + ':' + cale], { encoding: 'utf8' })))
}

function registru(text) {
  const lista = JSON.parse(text)
  if (lista.schema !== SCHEMA || !/^[a-f0-9]{40}$/u.test(lista.revizieInitiala)
    || !lista.statice || Array.isArray(lista.statice) || typeof lista.statice !== 'object'
    || !Object.values(lista.statice).every(numar => Number.isSafeInteger(numar) && numar > 0)) {
    throw new Error('Lista staticelor OnceLock moștenite este invalidă')
  }
  return lista
}

function limiteIstorice(repo, baza, initiala) {
  const istoric = git(repo, ['log', '--first-parent', '--full-history', '--diff-merges=first-parent', '--no-patch', '--format=%H', '--', LISTA],
    { encoding: 'utf8' }).trim().split(/\r?\n/u).filter(Boolean)
  if (baza && !/^0+$/u.test(baza)) {
    const ref = revizie(repo, baza)
    if (git(repo, ['ls-tree', ref, '--', LISTA]).length) istoric.push(ref)
  }
  return [...new Set(istoric)].map(rev => {
    if (!git(repo, ['ls-tree', rev, '--', LISTA]).length) return {}
    const vechi = registru(git(repo, ['show', rev + ':' + LISTA], { encoding: 'utf8' }))
    if (vechi.revizieInitiala !== initiala) {
      if (esteRebazareInainte(repo, vechi.revizieInitiala, initiala)) return null
      throw new Error('Revizia inițială a listei OnceLock a fost schimbată')
    }
    return vechi.statice
  }).filter(vechi => vechi !== null)
}

function main(argv) {
  const opt = nume => argv.includes(nume) ? argv[argv.indexOf(nume) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    const commit = revizie(repo, initiala)
    console.log(JSON.stringify({ schema: SCHEMA, revizieInitiala: commit, statice: cheiApeluri(laRevizie(repo, commit)) }, null, 1))
    return 0
  }
  const lista = registru(readFileSync(path.join(repo, LISTA), 'utf8'))
  const fisiere = cai(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'desktop'], { encoding: 'utf8' }))
  const aparitii = [...new Set(fisiere)].filter(cale => sursa(cale) && existsSync(path.join(repo, cale)))
    .flatMap(cale => masoaraOnceLock(cale, readFileSync(path.join(repo, cale), 'utf8')))
  const { noi } = comparaPlafon(aparitii, lista.statice)
  const reduse = comparaPlafon([], lista.statice, cheiApeluri(aparitii)).ridicate
  const ridicate = new Set(limiteIstorice(repo, opt('--fata-de'), lista.revizieInitiala)
    .flatMap(vechi => comparaPlafon([], lista.statice, vechi).ridicate))
  for (const { cale, rand, nume } of noi) console.error('OPRIT: nou static OnceLock în ' + cale + ':' + rand + ' (' + nume + ').')
  for (const cheie of [...ridicate]) console.error('OPRIT: plafonul staticului OnceLock a crescut: ' + cheie + '.')
  for (const cheie of reduse) console.error('OPRIT: scade lista pentru staticul OnceLock eliminat: ' + cheie + '.')
  console.log('Statice OnceLock: ' + aparitii.length + ' apariții, ' + noi.length + ' noi, ' + ridicate.size + ' plafoane ridicate, ' + reduse.length + ' intrări de scăzut.')
  return noi.length || ridicate.size || reduse.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) { console.error('OPRIT: verificarea staticelor OnceLock a eșuat: ' + error.message.split('\n')[0]); process.exitCode = 1 }
}
