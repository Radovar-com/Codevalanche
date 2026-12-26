#!/usr/bin/env node
// File-write primitives outside the two platform implementations may only disappear.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cheiApeluri, comparaPlafon, scaneazaScrieriNode } from './fs-sync-ui.mjs'
import { bazaDeJudecat } from './gard-nou.mjs'

const RADACINI = ['app', 'lib', 'components', 'desktop', 'hooks', 'web-remote']
const LISTA = 'scripts/disciplina/garduri/scrieri-directe.json'
const SCRIITORI = new Set([
  'desktop/native/rust/kernel/codevalanche-fs-journal/src/atomic.rs',
  'desktop/native/rust/kernel/codevalanche-fs-journal/src/atomic_publish.rs',
  'desktop/bridge/durable-file-io.mjs',
  // The Win32 write-through rename under fs-journal's `atomic` (fs-journal forbids unsafe code).
  'desktop/native/rust/codevalanche-process-birth/src/write_through.rs',
])
const PRODUSE = new Set(RADACINI)
const JS = /\.[cm]?[jt]sx?$/u
const RUST = /\.rs$/u
const CANDIDAT = '(^|[^[:alnum:]_])(fs|promises|File|OpenOptions|WriteFile|MoveFileExW|ReplaceFileW)([^[:alnum:]_]|$)'
const sursa = cale => PRODUSE.has(cale.split('/')[0]) && !SCRIITORI.has(cale)
  && (JS.test(cale) || RUST.test(cale)) && !/\.d\.[cm]?ts$/u.test(cale)
  && !/(?:^|\/)(?:test|tests|__tests__|test_support|test-fixtures|fixtures|generated|vendor|node_modules)\//u.test(cale)
  && !/(?:[._-](?:test|tests|spec)|[._-]generated)\.[cm]?[jt]sx?$|_(?:test|tests)\.rs$/u.test(cale)
  // Programele de probă din examples/ nu ajung în aplicația instalată.
  && !/(?:^|\/)native\/rust\/(?:.*\/)?examples\//u.test(cale)

const MOT_RUST = /(?:br|r)(#*)"(?:[^"]|"(?!\1))*"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^'\\\r\n])'|\/\/[^\r\n]*|\/\*|[A-Za-z_][A-Za-z0-9_]*|::|\S/gu
const FS_RUST = /^(?:std|tokio|async_std|cap_std)::fs$/u
const SCRIERI_RUST = new Set(['write', 'rename', 'copy', 'hard_link', 'soft_link'])
const SCRIERI_WINDOWS = new Set(['WriteFile', 'MoveFileExW', 'ReplaceFileW'])

export function tokenuriRust(text, { comentariiLinie } = {}) {
  const tokens = []
  let sariPanaLa = 0
  for (const m of text.matchAll(MOT_RUST)) {
    if (m.index < sariPanaLa) continue
    if (m[0].startsWith('//')) {
      comentariiLinie?.push({ text: m[0], inceput: m.index })
      continue
    }
    if (m[0] === '/*') {
      let i = m.index + 2
      for (let nivel = 1; nivel && i < text.length; i++) {
        const pereche = text.slice(i, i + 2)
        if (pereche === '/*') { nivel++; i++ }
        else if (pereche === '*/') { nivel--; i++ }
      }
      sariPanaLa = i
      continue
    }
    tokens.push({ text: m[0], inceput: m.index })
  }
  return tokens
}

function inchidere(cod, i, stanga, dreapta) {
  let nivel = 1
  for (let j = i + 1; j < cod.length; j++) {
    if (cod[j] === stanga) nivel++
    if (cod[j] === dreapta && --nivel === 0) return j
  }
  return cod.length - 1
}

function caleRust(cod, i) {
  let capat = i
  while (cod[capat + 1] === '::' && /^\w+$/u.test(cod[capat + 2] ?? '')) capat += 2
  return [cod.slice(i, capat + 1).join(''), capat]
}

function importuriRust(cod) {
  const aliasuri = new Map()
  function citeste(i, prefix = []) {
    const [cale, capat] = caleRust(cod, i)
    const parti = [...prefix, ...(cale ? cale.split('::') : [])]
    i = cale ? capat + 1 : i
    if (cod[i] === '::') i++
    if (cod[i] === '{') {
      i++
      while (i < cod.length && cod[i] !== '}' && cod[i] !== ';') {
        const urmator = citeste(i, parti)
        if (urmator <= i) break
        i = urmator + Number(cod[urmator] === ',')
      }
      return i + Number(cod[i] === '}')
    }
    const nume = cod[i] === 'as' ? cod[i + 1] : parti.at(-1) === 'self' ? parti.at(-2) : parti.at(-1)
    const sursa = (parti.at(-1) === 'self' ? parti.slice(0, -1) : parti).join('::')
    if (nume && /^(?:(?:std|tokio|async_std|cap_std)::fs\b|windows(?:_sys)?::)/u.test(sursa)) {
      aliasuri.set(nume, sursa)
    }
    return i + (cod[i] === 'as' ? 2 : 0)
  }
  for (let i = 0; i < cod.length; i++) if (cod[i] === 'use') citeste(i + 1)
  return aliasuri
}

function scaneazaRust(cale, text) {
  if (!/(?:\bfs\b|File|OpenOptions)/u.test(text)) return []
  const tokens = tokenuriRust(text)
  const cod = tokens.map(t => t.text)
  const aliasuri = importuriRust(cod)
  const apeluri = []
  const randuri = [0]
  const domenii = [new Map()]
  for (const rand of text.split('\n')) randuri.push(randuri.at(-1) + rand.length + 1)

  function retine(i, metoda, paranteza, prefix = []) {
    const final = inchidere(cod, paranteza, '(', ')')
    const amprenta = createHash('sha256').update(JSON.stringify([...prefix, ...cod.slice(paranteza + 1, final)])).digest('hex').slice(0, 20)
    const offset = tokens[i].inceput
    apeluri.push({ cale, rand: randuri.findIndex(start => start > offset), metoda, cheie: [cale, metoda, amprenta].join('|') })
  }

  function optiuni(i, dupaBaza, moduri) {
    let p = dupaBaza
    while (cod[p] === '.' && cod[p + 2] === '(') {
      const [setare, valoare] = [cod[p + 1], cod[p + 3]]
      if (/^(?:write|append|create|create_new|truncate)$/u.test(setare)) moduri.set(setare, valoare !== 'false')
      if (setare === 'open' && [...moduri.values()].some(Boolean)) {
        const active = [...moduri].filter(([, pornit]) => pornit).map(([nume]) => nume).sort()
        retine(i, 'OpenOptions::open', p + 2, active)
      }
      p = inchidere(cod, p + 2, '(', ')') + 1
    }
    return p
  }

  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#' && (cod.slice(i, i + 7).join('') === '#[cfg(test)]' || cod.slice(i, i + 4).join('') === '#[test]')) {
      while (i < cod.length && cod[i] !== '{' && cod[i] !== ';') i++
      if (cod[i] === '{') i = inchidere(cod, i, '{', '}')
      continue
    }
    if (cod[i] === '{') domenii.push(new Map())
    if (cod[i] === '}' && domenii.length > 1) domenii.pop()
    if (cod[i] === 'let') {
      const declaratie = i + (cod[i + 1] === 'mut' ? 2 : 1)
      if (/^\w+$/u.test(cod[declaratie] ?? '')) domenii.at(-1).set(cod[declaratie], null)
    }
    if (!/^\w+$/u.test(cod[i]) || cod[i - 1] === '::' || cod[i - 1] === '.') continue
    if (cod[i + 1] === '.') {
      const domeniu = domenii.findLast(d => d.has(cod[i]))
      const moduri = domeniu?.get(cod[i])
      if (moduri) optiuni(i, i + 1, moduri)
    }
    const [nume, capat] = caleRust(cod, i)
    if (cod[capat + 1] !== '(') continue
    // An `extern` declaration (`fn MoveFileExW(...)`) names the function; it is not a call.
    if (cod[i - 1] === 'fn') continue
    const [primul, ...restul] = nume.split('::')
    const calificat = [aliasuri.get(primul) ?? primul, ...restul].join('::')
    const parti = calificat.split('::')
    const metoda = parti.at(-1)
    const modul = parti.slice(0, -1).join('::')
    if ((FS_RUST.test(modul) && SCRIERI_RUST.has(metoda)) || SCRIERI_WINDOWS.has(metoda)) {
      retine(i, metoda, capat + 1)
    } else if (modul.endsWith('::File') && FS_RUST.test(parti.slice(0, -2).join('::')) && /^create(?:_new)?$/u.test(metoda)) {
      retine(i, 'File::' + metoda, capat + 1)
    } else if (/(?:std|tokio|async_std|cap_std)::fs::(?:File::options|OpenOptions::new)$/u.test(calificat)) {
      const moduri = new Map()
      const dupaApel = inchidere(cod, capat + 1, '(', ')') + 1
      const final = optiuni(i, dupaApel, moduri)
      if (cod[i - 1] === '=' && cod[final] === ';' && !cod.slice(dupaApel, final).includes('open')) {
        const local = cod[i - 2]
        if (domenii.at(-1).has(local)) domenii.at(-1).set(local, moduri)
      }
    }
  }
  return apeluri
}

export function masoaraScrieriDirecte(cale, text) {
  if (!sursa(cale)) return []
  return RUST.test(cale) ? scaneazaRust(cale, text) : scaneazaScrieriNode(cale, text)
}

const git = (repo, argv, options) => execFileSync('git', argv, { cwd: repo, maxBuffer: 64 << 20, ...options })
const caiDin = output => output.toString('utf8').split('\0').filter(Boolean).filter(sursa)
const dinProiect = (repo, cale) => readFileSync(path.join(repo, cale), 'utf8')

function cautaLaRevizie(repo, rev) {
  // Read the initial exceptions from a committed tree, never from the candidate.
  const r = spawnSync('git', ['grep', '-l', '-I', '-z', '-E', CANDIDAT, rev, '--', ...RADACINI], { cwd: repo, maxBuffer: 64 << 20 })
  if (r.status === 1) return []
  if (r.status !== 0) throw r.error ?? new Error(r.stderr.toString())
  const cai = caiDin(Buffer.from(r.stdout.toString('utf8').split('\0').map(cale => cale.slice(rev.length + 1)).join('\0')))
  const lot = git(repo, ['cat-file', '--batch'], { input: cai.map(cale => rev + ':' + cale + '\n').join('') })
  const apeluri = []
  let offset = 0
  for (const cale of cai) {
    const antet = lot.indexOf(10, offset)
    const m = / blob (\d+)$/u.exec(lot.toString('ascii', offset, antet))
    if (!m) throw new Error('Fișierul nu poate fi citit la revizia dată: ' + cale)
    const corp = antet + 1
    offset = corp + Number(m[1]) + 1
    apeluri.push(...masoaraScrieriDirecte(cale, lot.toString('utf8', corp, offset - 1)))
  }
  return apeluri
}

function main(argv) {
  const opt = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    const apeluri = cautaLaRevizie(repo, initiala)
    console.log(JSON.stringify({
      despre: 'Scrieri directe moștenite per fișier, operație și amprentă a argumentelor. Lista poate doar să scadă.',
      apeluri: cheiApeluri(apeluri),
    }, null, 1))
    return 0
  }

  const cai = caiDin(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...RADACINI]))
  const apeluri = [...new Set(cai)].filter(cale => existsSync(path.join(repo, cale)))
    .flatMap(cale => masoaraScrieriDirecte(cale, dinProiect(repo, cale)))
  const inventar = JSON.parse(dinProiect(repo, LISTA))
  const lista = inventar.apeluri
  const baza = bazaDeJudecat(repo, opt('--fata-de'), 'scrieri-directe')
  let veche = lista
  if (baza && !/^0+$/u.test(baza) && git(repo, ['ls-tree', baza, '--', LISTA]).length) {
    veche = JSON.parse(git(repo, ['show', baza + ':' + LISTA], { encoding: 'utf8' })).apeluri
  }
  const { noi, ridicate } = comparaPlafon(apeluri, lista, veche)
  for (const { cale, rand, metoda } of noi) console.error('OPRIT: scriere directă nouă în ' + cale + ':' + rand + ' (' + metoda + ').')
  for (const cheie of ridicate) console.error('OPRIT: plafonul scrierilor directe a fost ridicat: ' + cheie + '.')
  if (noi.length || ridicate.length) return 1
  if (argv.includes('--strange-lista')) {
    const curente = cheiApeluri(apeluri)
    const pastrate = Object.entries(lista).filter(([cheie]) => curente[cheie] > 0)
      .map(([cheie, maxim]) => [cheie, Math.min(maxim, curente[cheie])])
    inventar.apeluri = Object.fromEntries(pastrate)
    writeFileSync(path.join(repo, LISTA), JSON.stringify(inventar, null, 1) + '\n')
  }
  console.log('Scrieri directe: ' + apeluri.length + ' apeluri moștenite, niciunul nou.')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
