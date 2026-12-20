#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cheiApeluri, comparaPlafon } from './fs-sync-ui.mjs'
import { esteRebazareInainte } from './gard-nou.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { capatDeclaratie, cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const LISTA = 'scripts/disciplina/garduri/unsafe-safety.json'
const SCHEMA = 'codevalanche.disciplina-unsafe-safety@1'
const sursa = cale => /^desktop\/.*\.rs$/u.test(cale)
  && !/(?:^|\/)(?:tests|benches|examples|fixtures|vendor|target)\//u.test(cale.split('/src/')[0])
const corpuriNumite = new Set(['fn', 'mod', 'impl', 'trait'])
function justificari(text, comentarii) {
  const inceputuri = [0]
  for (const rand of text.split('\n')) inceputuri.push(inceputuri.at(-1) + rand.length + 1)
  const randLa = offset => inceputuri.findIndex(inceput => inceput > offset)
  const peRand = new Map()
  for (const comentariu of comentarii) {
    const rand = randLa(comentariu.inceput)
    if (!text.slice(inceputuri[rand - 1], comentariu.inceput).trim()) peRand.set(rand, comentariu.text)
  }
  function explicat(rand, tokens, i) {
    for (let j = i - 1; j >= 0 && tokens[j].inceput >= inceputuri[rand - 1]; j--) {
      if ([';', '{', '}', 'unsafe'].includes(tokens[j].text)) return false
    }
    const continuare = []
    for (let r = rand - 1; peRand.has(r); r--) {
      const comentariu = peRand.get(r)
      const marcaj = /^\/\/\s*SAFETY:\s*(.*)$/u.exec(comentariu)
      if (marcaj) {
        const explicatie = [marcaj[1], ...continuare].join(' ').trim()
        return /[\p{L}\p{N}]/u.test(explicatie) && !/^(?:TODO|FIXME)\b/iu.test(explicatie)
      }
      continuare.unshift(comentariu.slice(2).trim())
    }
    return false
  }
  return { randLa, explicat }
}

export function masoaraUnsafeFaraSafety(cale, text) {
  if (!sursa(cale) || !/\bunsafe\b/u.test(text)) return []
  const normalizat = text.replaceAll('\r\n', '\n')
  const comentariiLinie = []
  const tokens = tokenuriRust(normalizat, { comentariiLinie }), cod = tokens.map(token => token.text)
  const { sfarsituri: limite } = delimitatoriRust(cod)
  const numeCorp = new Map(), domenii = [], gasite = []
  const { randLa, explicat } = justificari(normalizat, comentariiLinie)
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#') {
      const intern = cod[i + 1] === '!'
      const inceput = i + (intern ? 2 : 1), sfarsit = limite.get(inceput)
      if (cod[inceput] !== '[' || sfarsit === undefined) continue
      const textAtribut = cod.slice(inceput + 1, sfarsit).join('')
      const doarTest = (cod[inceput + 1] === 'cfg' && cod[inceput + 2] === '(' && cereTest(cod, limite, inceput + 3))
        || /^(?:test|tokio::test(?:\(.*\))?)$/u.test(textAtribut)
      if (doarTest && intern && !domenii.length) break
      i = doarTest ? (intern ? domenii.at(-1).capat - 1 : sfarsitTest(cod, limite, sfarsit + 1)) : sfarsit
      continue
    }
    if (corpuriNumite.has(cod[i]) && (cod[i] === 'impl' || /^[A-Za-z_]\w*$/u.test(cod[i + 1] ?? ''))) {
      const corp = capatDeclaratie(cod, limite, i + 1, true)
      if (cod[corp] === '{' && !numeCorp.has(corp)) {
        const nume = cod[i] === 'impl' ? cod.slice(i + 1, corp).join(' ') : cod[i + 1]
        numeCorp.set(corp, cod[i] + ' ' + nume)
      }
    }
    if (cod[i] === '{') domenii.push({ proprietar: numeCorp.get(i), capat: limite.get(i) })
    if (cod[i] === '}') domenii.pop()
    if (cod[i] !== 'unsafe' || (cod[i + 1] !== '{' && cod[i + 1] !== 'impl')) continue
    const rand = randLa(tokens[i].inceput)
    if (explicat(rand, tokens, i)) continue
    const deschidere = cod[i + 1] === '{' ? i + 1 : capatDeclaratie(cod, limite, i + 2, true)
    const capat = limite.get(deschidere)
    if (capat === undefined) continue
    const proprietar = domenii.map(cadru => cadru.proprietar).filter(Boolean)
    const id = createHash('sha256').update(JSON.stringify([proprietar, cod.slice(i, capat + 1)])).digest('hex').slice(0, 20)
    gasite.push({ cale, rand, cheie: cale + '|' + id })
  }
  return gasite
}

const git = (repo, args, opt) => execFileSync('git', args, { cwd: repo, maxBuffer: 64 << 20, ...opt })
const cai = text => text.split('\0').filter(Boolean)
const revizie = (repo, ref) => git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { encoding: 'utf8' }).trim()

function laRevizie(repo, rev) {
  const r = spawnSync('git', ['grep', '-l', '-I', '-z', '-F', 'unsafe', rev, '--', 'desktop'], { cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20 })
  if (r.status === 1) return []
  if (r.status !== 0) throw r.error ?? new Error(r.stderr.trim())
  const fisiere = cai(r.stdout).map(cale => cale.slice(rev.length + 1)).filter(sursa)
  if (!fisiere.length) return []
  const lot = git(repo, ['cat-file', '--batch'], { input: fisiere.map(cale => rev + ':' + cale + '\n').join('') })
  let offset = 0
  return fisiere.flatMap(cale => {
    const antet = lot.indexOf(10, offset)
    const marime = / blob (\d+)$/u.exec(lot.toString('ascii', offset, antet))
    if (!marime) throw new Error('Nu se poate citi ' + cale + ' la ' + rev)
    const start = antet + 1
    offset = start + Number(marime[1]) + 1
    return masoaraUnsafeFaraSafety(cale, lot.toString('utf8', start, offset - 1))
  })
}

function registru(text) {
  const lista = JSON.parse(text)
  if (lista.schema !== SCHEMA || !/^[a-f0-9]{40}$/u.test(lista.revizieInitiala)
    || !lista.unsafe || Array.isArray(lista.unsafe) || typeof lista.unsafe !== 'object'
    || !Object.values(lista.unsafe).every(numar => Number.isSafeInteger(numar) && numar > 0)) {
    throw new Error('Lista unsafe fără SAFETY moștenite este invalidă')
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
      throw new Error('Revizia inițială a listei unsafe a fost schimbată')
    }
    return vechi.unsafe
  }).filter(vechi => vechi !== null)
}

function main(argv) {
  const opt = nume => argv.includes(nume) ? argv[argv.indexOf(nume) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    const commit = revizie(repo, initiala)
    console.log(JSON.stringify({ schema: SCHEMA, revizieInitiala: commit, unsafe: cheiApeluri(laRevizie(repo, commit)) }, null, 1))
    return 0
  }
  const lista = registru(readFileSync(path.join(repo, LISTA), 'utf8'))
  const fisiere = cai(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'desktop'], { encoding: 'utf8' }))
  const aparitii = [...new Set(fisiere)].filter(cale => sursa(cale) && existsSync(path.join(repo, cale)))
    .flatMap(cale => masoaraUnsafeFaraSafety(cale, readFileSync(path.join(repo, cale), 'utf8')))
  const { noi } = comparaPlafon(aparitii, lista.unsafe)
  const reduse = comparaPlafon([], lista.unsafe, cheiApeluri(aparitii)).ridicate
  const ridicate = new Set(limiteIstorice(repo, opt('--fata-de'), lista.revizieInitiala)
    .flatMap(vechi => comparaPlafon([], lista.unsafe, vechi).ridicate))
  for (const { cale, rand } of noi) console.error('OPRIT: unsafe nou fără // SAFETY: în ' + cale + ':' + rand + '.')
  for (const cheie of [...ridicate]) console.error('OPRIT: plafonul unsafe fără SAFETY a crescut: ' + cheie + '.')
  for (const cheie of reduse) console.error('OPRIT: scade lista pentru unsafe documentat sau eliminat: ' + cheie + '.')
  console.log('Unsafe fără SAFETY: ' + aparitii.length + ' apariții, ' + noi.length + ' noi, ' + ridicate.size + ' plafoane ridicate, ' + reduse.length + ' intrări de scăzut.')
  return noi.length || ridicate.size || reduse.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) { console.error('OPRIT: verificarea unsafe fără SAFETY a eșuat: ' + error.message.split('\n')[0]); process.exitCode = 1 }
}
