#!/usr/bin/env node
// Rulează doar testele pe care le atinge schimbarea.
//
//   node scripts/testing/doar-schimbarea.mjs                    schimbările nesalvate (față de HEAD)
//   node scripts/testing/doar-schimbarea.mjs --fata-de <commit> tot ce s-a schimbat de la acel commit
//   node scripts/testing/doar-schimbarea.mjs --lista            doar arată testele alese și de ce
//   node scripts/testing/doar-schimbarea.mjs --lista --json     plan JSON, fără a lansa teste
//   node scripts/testing/doar-schimbarea.mjs --suita <nume> [--fara-carlige] [-- <argumente>]
//   node scripts/testing/doar-schimbarea.mjs --proba-regresie --test <fișier> --caz <nume exact> --sursa <fișier> [...]
//
// Un test intră dacă s-a schimbat, importă cod afectat sau pomenește o sursă afectată.
// Schimbarea doar a scripturilor npm alege testul intrării și testele numite explicit de comenzile
// modificate. Configurarea comună cere o suită explicită. Ieșire țintită: 0 verde, 1 roșu, 2 comună.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'
import { suiteCatalog } from './impact-suites.mjs'
import { COD, TEST, GENERATED, contract, syntaxVersion, referinte } from './impact-syntax.mjs'
export { COD, TEST, GENERATED, cereri, referinte } from './impact-syntax.mjs'
import { rustEnvironment } from '../rust-toolchain.mjs'
import { cargoArgs, selectRust } from './impact-rust.mjs'
export { planRust } from './impact-rust.mjs'
import { readChanges } from './impact-git.mjs'
import { readSources } from './impact-cache.mjs'
import { parseVerificationSuites } from './verification-suites.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const COMUNE = /^(?:package\.json|package-lock\.json|tsconfig[^/]*\.json|next\.config\.mjs|\.dependency-cruiser\.cjs|scripts\/prepare-contained-fs-test-probe\.mjs)$/u
const EXT = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx',
  '/index.ts', '/index.tsx', '/index.mjs', '/index.js', '/index.mts', '/index.cts', '/index.cjs', '/index.jsx', '.json']
const EXT_SURSA = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }
const TEST_INTRARE = 'tests/shared/doar-schimbarea.test.mjs'
const PREGATIRE = 'scripts/prepare-contained-fs-test-probe.mjs'
const CATALOG = 'scripts/testing/verification-suites.json'
const LANSATOR_SUITE = 'scripts/testing/verification-suites.mjs'

// Keep every viable source. A removed TS file can still be imported via .js,
// even if a replacement file is present in the new tree.
function *candidati(baza, exista) {
  for (const e of EXT) if (exista(baza + e)) yield baza + e
  const extensie = path.posix.extname(baza)
  for (const e of EXT_SURSA[extensie] ?? []) {
    const sursa = baza.slice(0, -extensie.length) + e
    if (exista(sursa)) yield sursa
  }
}

function *tinte(value) {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object') {
    for (const [k,v] of Object.entries(value)) if (k !== 'types') yield *tinte(v)
  }
}

function *potriviri(map, spec) {
  for (const [key, value] of Object.entries(map ?? {})) {
    const at = key.indexOf('*')
    if (at === -1) {
      if (key === spec) yield *tinte(value)
    } else if (spec.startsWith(key.slice(0,at)) && spec.endsWith(key.slice(at + 1))) {
      const match = spec.slice(at, spec.length - key.length + at + 1)
      for (const target of tinte(value)) yield target.replaceAll('*', () => match)
    }
  }
}

function *rezolvari(din, spec, exista, options, seen = new Set()) {
  if (seen.has(spec) || seen.size > 64) return
  seen.add(spec)
  const { pachet, paths, baseUrl } = options
  const cerere = spec.replace(/[?#].*$/u, (suffix, i) => i ? '' : suffix)
  if (cerere.startsWith('.')) {
    yield *candidati(path.posix.join(path.posix.dirname(din), cerere), exista)
    return
  }
  if (cerere.startsWith('@/')) yield *candidati(cerere.slice(2), exista)
  for (const p of potriviri(paths, cerere)) yield *candidati(path.posix.join(baseUrl ?? '', p), exista)
  if (baseUrl !== undefined) yield *candidati(path.posix.join(baseUrl, cerere), exista)
  const { name, exports, imports } = pachet ?? {}
  if (cerere.startsWith('#')) {
    for (const p of potriviri(imports, cerere)) {
      if (p.startsWith('./')) yield *candidati(p.slice(2), exista)
      else yield *rezolvari(din, p, exista, options, seen)
    }
  }
  if (name && (cerere === name || cerere.startsWith(name + '/'))) {
    const map = exports && Object.keys(exports).some(k => k.startsWith('.')) ? exports : { '.': exports ?? pachet.main }
    for (const p of potriviri(map, '.' + cerere.slice(name.length))) {
      if (p.startsWith('./')) yield *candidati(p.slice(2), exista)
    }
  }
}

export function rezolva(din, cerere, exista) {
  return rezolvari(din, cerere, exista, {}).next().value ?? null
}
function citestePachet(text) {
  try {
    const value = JSON.parse(text)
    if (!value || Array.isArray(value) || typeof value !== 'object') return null
    const { scripts = {}, ...metadate } = value
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)
      || Object.values(scripts).some(x => typeof x !== 'string')) return null
    return { scripts, metadate }
  } catch { return null }
}

function citesteCatalog(text) {
  try {
    return parseVerificationSuites(text)
  } catch { return null }
}

function scripturiSchimbate(pachet) {
  const inainte = citestePachet(pachet?.inainte)
  const acum = citestePachet(pachet?.actual)
  const vechiDefinitii = citesteCatalog(pachet?.catalogInainte)
  const definitii = citesteCatalog(pachet?.catalogActual)
  if (!inainte || !acum || !vechiDefinitii || !definitii || !isDeepStrictEqual(inainte.metadate, acum.metadate)) return null
  const vechi = { ...vechiDefinitii, ...inainte.scripts }
  const actuale = { ...definitii, ...acum.scripts }
  // Un alias scos nu schimbă testele la care trimitea. Citim numai comenzile noi ori modificate.
  return Object.entries(actuale).filter(([nume, comanda]) => comanda !== vechi[nume])
}

function numeDeTeste(comanda) {
  const teste = []
  for (const token of comanda.matchAll(/"([^"]+)"|'([^']+)'|([^\s"';&|<>]+)/gu)) {
    const fisier = path.posix.normalize((token[1] ?? token[2] ?? token[3]).replaceAll('\\', '/'))
    if (TEST.test(fisier) || /^scripts\/.*\.test\.[cm]?[jt]sx?$/u.test(fisier)) teste.push(fisier)
  }
  return teste
}

function indexNumeDistinctive(cai) {
  const index = new Map()
  for (const cale of cai) {
    const nume = path.posix.basename(cale)
    const radacina = nume.slice(0, nume.length - path.posix.extname(nume).length)
    if (radacina.length < 8 || !/[-_]|[a-z][A-Z]/u.test(radacina)) continue
    for (const forma of new Set([nume, radacina])) {
      const cheie = forma.toLowerCase()
      if (!index.has(cheie)) index.set(cheie, cale)
      else if (index.get(cheie) !== cale) index.set(cheie, null)
    }
  }
  return index
}

function rezolvaMentiune(test, mentiune, exista, distinctive) {
  const scrisa = mentiune.replaceAll('\\', '/')
  if (!scrisa || /^(?:\/|[a-z][a-z\d+.-]*:)/iu.test(scrisa)) return null
  if (scrisa.startsWith('@/') || scrisa.startsWith('../')) return rezolva(test, scrisa, exista)
  if (!scrisa.includes('/')) return distinctive.get(scrisa.toLowerCase()) ?? null
  if (scrisa.startsWith('./')) {
    const relativ = rezolva(test, scrisa, exista)
    if (relativ) return relativ
  }
  const dinRadacina = path.posix.normalize(scrisa)
  if (exista(dinRadacina)) return dinRadacina
  return rezolva(test, './' + dinRadacina, exista)
}

// Directory readers (policy checks, fixture discovery and generators) consume
// additions and removals too. Index only changed ancestors, not the whole tree.
function scanReaders(changed, link) {
  const folders = new Map()
  for (const file of changed) {
    for (let dir = path.posix.dirname(file); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) {
      if (!folders.has(dir)) folders.set(dir, [])
      folders.get(dir).push(file)
    }
  }
  return (reader, value) => {
    const raw = value.replaceAll('\\','/')
    if (raw.startsWith('/') || raw.includes('\0') || raw.length > 512) return
    const relative = path.posix.join(path.posix.dirname(reader), raw)
    const candidates = raw.startsWith('@/') ? [raw.slice(2)]
      : raw.startsWith('../') ? [relative] : [raw,relative]
    for (const name of candidates) {
      const pattern = path.posix.normalize(name).replace(/\/$/u, '')
      for (const file of folders.get(pattern) ?? []) link(file, reader, 'scanează ' + pattern)
      if (!pattern.includes('*') || /[\s\r\n]/u.test(pattern)) continue
      const prefix = pattern.split(/[?*[{]/u,1)[0]
      for (const file of changed) {
        if (file.startsWith(prefix) && path.posix.matchesGlob(file,pattern)) link(file,reader,'scanează ' + pattern)
      }
    }
  }
}

const suntRetete = f => f === 'package.json' || f === CATALOG

/** Alegerea fără disc. Căile șterse rămân noduri posibile, dar nu teste executabile. */
export function alege(fisiere, schimbate, { pachet, cai = [], paths, baseUrl, testeExplicite = [], strict = false, nativeOnly } = {}) {
  const reteteSchimbate = schimbate.some(suntRetete)
  const scripturi = reteteSchimbate ? scripturiSchimbate(pachet) : []
  const comune = schimbate.filter(f => suntRetete(f) ? scripturi === null : COMUNE.test(f))
  if (comune.length) return { comuna: comune }
  const exista = f => Object.hasOwn(fisiere, f)
  const cunoscute = new Set([...cai, ...schimbate, ...Object.keys(fisiere)])
  const distinctive = indexNumeDistinctive(cunoscute)
  const eCunoscut = cale => cunoscute.has(cale)
  const opt = { pachet: citestePachet(pachet?.actual)?.metadate, paths, baseUrl }
  const explicite = new Set(testeExplicite)
  const eTest = f => exista(f) && (TEST.test(f) || explicite.has(f))
  const dependenti = new Map(), dinamice = new Set(), generate = new Set()
  function leaga(tinta, f, motiv) {
    if (!tinta || tinta === f) return
    if (!dependenti.has(tinta)) dependenti.set(tinta, new Map())
    const copii = dependenti.get(tinta)
    if (!copii.has(f)) copii.set(f, motiv)
  }
  const scan = scanReaders(schimbate, leaga)
  if (cunoscute.has(CATALOG) && exista(LANSATOR_SUITE)) leaga(CATALOG, LANSATOR_SUITE)
  for (const [f, text] of Object.entries(fisiere)) {
    if (GENERATED.test(f)) {
      const data = typeof text === 'string' ? contract(text) : text
      const dir = path.posix.dirname(f)
      for (const input of data.inputs) leaga(input, f)
      if (data.crate) for (const source of schimbate) {
        if (source.startsWith(data.crate + '/')) leaga(source, f)
      }
      const outputs = data.artifacts.length
        ? data.artifacts.map(name => eCunoscut(name) ? name : path.posix.join(dir,name))
        : [...cunoscute].filter(name => path.posix.dirname(name) === dir && name !== f)
      for (const output of outputs) {
        leaga(f, output)
        generate.add(output)
      }
      continue
    }
    const refs = typeof text === 'string' ? referinte(text, f, true) : text
    if (refs.dinamic) dinamice.add(f)
    for (const [start, end] of refs.sabloane ?? []) {
      const prefix = start.startsWith('@/') ? start.slice(2) : path.posix.join(path.posix.dirname(f),start)
      const extensions = [end, ...(EXT_SURSA[end] ?? [])]
      let matched = false
      for (const file of cunoscute) {
        if (file.startsWith(prefix) && extensions.some(ext => file.endsWith(ext))) {
          leaga(file, f)
          matched = true
        }
      }
      if (!matched) dinamice.add(f)
    }
    for (const c of refs.importuri) {
      for (const t of rezolvari(f, c, eCunoscut, opt)) leaga(t, f)
    }
    for (const root of refs.roots ?? []) scan(f, root)
    for (const mentiune of refs.mentiuni) {
      const tinta = rezolvaMentiune(f, mentiune, eCunoscut, distinctive)
      if (tinta) leaga(tinta, f, 'pomenește ' + path.posix.basename(tinta))
    }
  }

  const teste = new Map()
  if (reteteSchimbate && exista(TEST_INTRARE)) teste.set(TEST_INTRARE, 'comenzile de verificare')
  const discover = strict && scripturi.length ? suiteCatalog(Object.keys(fisiere), {
    ...citesteCatalog(pachet.catalogActual), ...citestePachet(pachet.actual).scripts,
  }) : null
  for (const [nume, comanda] of scripturi) {
    const suite = discover?.(nume)
    if (suite?.missing.length) return { comuna: schimbate.filter(suntRetete) }
    for (const t of suite?.tests ?? numeDeTeste(comanda)) if (exista(t) && !teste.has(t)) teste.set(t, 'scriptul ' + nume)
  }

  // Traverse each edge only once, including cycles and diamonds. Propagate
  // reachability back to every seed, not just the first one to reach a test.
  const coada = new Map()
  const parinti = new Map()
  const acoperite = new Set()
  const surse = schimbate.filter(s => s !== 'package.json')
  for (const s of surse) {
    coada.set(s, s)
    if (eTest(s)) teste.set(s, teste.get(s) ?? 'testul e schimbat')
  }
  for (const [f, sursa] of coada) {
    if (eTest(f)) {
      acoperite.add(f)
    }
    if (f === PREGATIRE) comune.push(sursa)
    for (const [d, motiv] of dependenti.get(f) ?? []) {
      if (!parinti.has(d)) parinti.set(d, [])
      parinti.get(d).push(f)
      if (coada.has(d)) continue
      coada.set(d, sursa)
      if (eTest(d)) teste.set(d, motiv ?? 'importă ' + sursa)
    }
  }
  // Unknown targets keep the loader's actual importers. A file that merely
  // names the loader is relevant when the loader changes, not for every diff.
  // Never count speculative edges as proof of coverage for a changed source.
  const generated = [...generate].filter(f => coada.has(f))
  const onlyRust = !comune.length && nativeOnly?.(coada.keys(), generated)
  if (!onlyRust && surse.some(s => !TEST.test(s) && !/^(?:docs|audit)\//u.test(s))) {
    for (const f of dinamice) {
      if (f === PREGATIRE) comune.push(f)
      if (eTest(f) && !teste.has(f)) teste.set(f, 'încărcare dinamică')
      for (const [d, motiv] of dependenti.get(f) ?? []) if (!motiv) dinamice.add(d)
    }
  }
  function missingFor(selected) {
    const reached = new Set(selected)
    for (const f of reached) for (const p of parinti.get(f) ?? []) reached.add(p)
    return surse.filter(s => !suntRetete(s) && !reached.has(s) && !/^(?:docs|audit)\//u.test(s)
      && (strict || COD.test(s)))
  }
  const neacoperite = missingFor(acoperite)
  return comune.length ? { comuna: [...new Set(comune)] } : { teste, neacoperite, missingFor, generate: generated }
}
// An ordinary Rust library cannot be the target of an opaque Node import.
// Keep the broad fallback for loadable libraries, generated code, unresolved
// ownership or a reachable JS module that could itself be loaded dynamically.
export function selectWithRust(files, changed, options, resolveRust) {
  let rust
  const nativeOnly = (reachable, generated) => {
    rust = resolveRust([...changed, ...generated])
    return !rust.loadable && !rust.unknown.length && !generated.length
      && changed.every(f => f.endsWith('.rs'))
      && ![...reachable].some(f => COD.test(f) && !TEST.test(f))
  }
  const selection = alege(files, changed, { ...options, nativeOnly })
  if (selection.comuna) return selection
  const neacoperite = [...new Set([...selection.neacoperite.filter(f => !rust.covered.includes(f)),...rust.unknown])]
  return { ...selection, neacoperite, rust: rust.groups }
}

export function selectie(root, schimbate, { pachet, testeExplicite, cache = true, includeRust = true } = {}) {
  const read = f => readFileSync(path.join(root, f), 'utf8')
  const config = existsSync(path.join(root,'tsconfig.json')) ? ts.parseConfigFileTextToJson('tsconfig.json',read('tsconfig.json')) : {}
  if (config.error || config.config?.extends) return { comuna: ['tsconfig.json'] }
  const { paths, baseUrl } = config.config?.compilerOptions ?? {}
  const pkg = pachet ?? { actual: read('package.json') }
  if (!citestePachet(pkg.actual)) return { comuna: ['package.json'] }
  const retete = schimbate.some(suntRetete) ? scripturiSchimbate(pkg) : []
  const comune = schimbate.filter(f => suntRetete(f) ? retete === null : COMUNE.test(f))
  if (comune.length) return { comuna: comune }
  const index = readSources(root, {
    version: syntaxVersion, cache,
    accepts: f => (COD.test(f) || GENERATED.test(f)) && !/(?:^|\/)node_modules\//u.test(f),
    parse: (text, f) => GENERATED.test(f) ? contract(text) : referinte(text, f, true),
  })
  const options = { pachet: pkg, cai: index.paths, paths, baseUrl, testeExplicite, strict: true }
  if (!includeRust) return alege(index.files, schimbate, options)
  const selection = selectWithRust(index.files, schimbate, options, files => selectRust(root, index.paths, files))
  const total = Object.keys(index.files).filter(f => TEST.test(f)).length
  return { ...selection, total, cache: index.cache }
}

function git(...a) { return execFileSync('git', a, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 }) }

function continutPachet(baza) {
  try {
    const catalog = path.join(repo, CATALOG)
    const catalogEmis = git('ls-tree', '--name-only', baza, '--', CATALOG).trim()
    return {
      inainte: git('show', baza + ':package.json'),
      actual: readFileSync(path.join(repo, 'package.json'), 'utf8'),
      catalogInainte: catalogEmis ? git('show', baza + ':' + CATALOG) : undefined,
      catalogActual: existsSync(catalog) ? readFileSync(catalog, 'utf8') : undefined,
    }
  } catch { return undefined }
}

/** Batches bound command-line size on Windows, retaining the runner's concurrency per batch. */
export function loturiTeste(teste, buget = 20_000) {
  const loturi = []
  let curent = []
  let lungime = 0
  for (const t of teste) {
    const cost = 2 * t.length + 3
    if (curent.length && lungime + cost > buget) {
      loturi.push(curent)
      curent = []
      lungime = 0
    }
    curent.push(t)
    lungime += cost
  }
  if (curent.length) loturi.push(curent)
  return loturi
}

function printPlan(changed, selection, started) {
  const unknown = selection?.comuna ?? selection?.neacoperite ?? []
  const status = !changed.length ? 'clean' : unknown.length ? 'full-required' : 'targeted'
  const tests = [...selection?.teste?.keys() ?? []].sort().map(file => ({file, reason: selection.teste.get(file)}))
  const cache = selection?.cache
  console.log(JSON.stringify({
    schema: 'codevalanche.test-selection@1', status, changed,
    node: { total: selection?.total ?? null, tests },
    cargo: selection?.rust ?? [], uncovered: unknown,
    cache: cache ? { parsed: cache.parsed, reused: cache.reused } : null,
    durationMs: Math.round(performance.now() - started),
  }))
  return unknown.length ? 2 : 0
}

async function main(argv) {
  if (argv[0] === '--proba-regresie') {
    const { probaRegresie } = await import('./proba-regresie.mjs')
    const rezultat = probaRegresie(repo, argv.slice(1))
    console.log(JSON.stringify(rezultat, null, 2))
    return rezultat.proved ? 0 : 1
  }
  if (argv[0] === '--suita') {
    const [, nume, ...argumente] = argv
    if (!nume || nume.startsWith('--')) throw new Error('--suita cere numele unei suite.')
    const lifecycle = argumente[0] !== '--fara-carlige'
    if (!lifecycle) argumente.shift()
    if (argumente[0] === '--') argumente.shift()
    const { runVerificationSuite } = await import('./verification-suites.mjs')
    return runVerificationSuite(repo, nume, argumente, { lifecycle })
  }

  const started = performance.now()
  const json = argv.includes('--json')
  const k = argv.indexOf('--fata-de')
  const fataDe = k >= 0 ? argv[k + 1] : undefined
  if (k >= 0 && (!fataDe || fataDe.startsWith('--'))) throw new Error('--fata-de cere un commit sau o ramură.')
  const { files: schimbate, base: baza } = readChanges(repo, fataDe)
  if (!schimbate.length && json) return printPlan([], null, started)
  if (!schimbate.length) { console.log('Nicio schimbare: nu e nimic de rulat.'); return 0 }
  const pachet = schimbate.some(suntRetete) ? continutPachet(baza) : undefined
  const r = selectie(repo, schimbate, { pachet, cache: !argv.includes('--no-cache') })
  if (json) return printPlan(schimbate, r, started)
  if (r.comuna) {
    console.log('Schimbare comună (' + r.comuna.join(', ') + '): nu se poate alege automat un set mic de teste.')
    return 2
  }
  if (r.neacoperite.length) {
    console.log('Fără acoperire sigură (' + r.neacoperite.join(', ') + '). Este necesară verificarea completă.')
    if (!argv.includes('--lista')) return 2
  }
  const teste = [...r.teste.keys()].sort()
  console.log(schimbate.length + ' fișiere schimbate → ' + teste.length + ' teste.')
  for (const group of r.rust) console.log('  cargo ' + cargoArgs(group).join(' '))
  if (argv.includes('--lista') || !teste.length && !r.rust.length) {
    for (const t of teste) console.log('  ' + t + '  (' + r.teste.get(t) + ')')
    return r.neacoperite.length ? 2 : 0
  }
  const flags = ['--experimental-strip-types', '--experimental-specifier-resolution=node', '--experimental-test-module-mocks',
    '--import', './scripts/prepare-contained-fs-test-probe.mjs', '--test', '--test-concurrency=4']
  let exit = 0
  for (const lot of loturiTeste(teste)) {
    const rulare = spawnSync(process.execPath, [...flags, '--', ...lot], { cwd: repo, stdio: 'inherit' })
    if (rulare.error) throw rulare.error
    if (rulare.status !== 0) exit = 1
  }
  for (const group of r.rust) {
    const result = spawnSync('cargo', cargoArgs(group), { cwd: repo, env: rustEnvironment(), stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) exit = 1
  }
  return exit
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The CLI owns its child environment, including indirect --suita launches.
  // A nested Node test runner otherwise skips files and returns code zero.
  delete process.env.NODE_TEST_CONTEXT
  process.exitCode = await main(process.argv.slice(2))
}
