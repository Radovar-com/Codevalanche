#!/usr/bin/env node
// Fiecare fișier de test numit de o listă care chiar rulează sau cere teste trebuie să existe.
// `node --test` sare fără să pice peste un fișier lipsă, așa că un test șters din greșeală
// lasă lista verde fără să mai ruleze nimic. Listele citite:
//   - scripts/testing/verification-suites.json (args, inclusiv șabloanele, și comenzile shell)
//   - package.json (scripts)
//   - .github/workflows/*.yml (rândurile care nu sunt comentarii)
//   - testul de module Rust: harta uneltelor obligatorii și suita rulată ca proces copil
//   - tests/super-regression/manifest/feature-contracts.json (scenariile; plus `owner` și `sourcePaths`,
//     fiindcă un contract al cărui proprietar a dispărut nu mai păzește nimic)
//   - scripts/test-platform-matrix.mjs (lista `files`)
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repoImplicit = path.join(aici, '../..')

const FISIER_TEST = /(?:^|[\s"'`(=,])((?:tests|teste|scripts|desktop|lib|app|components)\/[\w./@+*-]*\.(?:test|spec)\.(?:mts|mjs|cts|cjs|ts|tsx|js))(?=$|[\s"'`),;])/gu

function citeste(root, cale) {
  const plin = path.join(root, cale)
  return existsSync(plin) ? readFileSync(plin, 'utf8') : null
}

function caiDinText(text) {
  return [...text.matchAll(FISIER_TEST)].map(m => m[1])
}

function faraComentariiYaml(text) {
  return text.split(/\r?\n/u).filter(rand => !rand.trimStart().startsWith('#')).join('\n')
}

function dinSuite(root) {
  const text = citeste(root, 'scripts/testing/verification-suites.json')
  if (text === null) return []
  const out = []
  for (const [nume, suita] of Object.entries(JSON.parse(text).suites ?? {})) {
    const valori = [...(Array.isArray(suita.args) ? suita.args : []), ...(typeof suita.shell === 'string' ? [suita.shell] : [])]
    for (const v of valori) {
      if (typeof v !== 'string') continue
      for (const cale of caiDinText(v)) out.push({ lista: `verification-suites.json › ${nume}`, cale })
    }
  }
  return out
}

function dinPackage(root) {
  const text = citeste(root, 'package.json')
  if (text === null) return []
  return Object.entries(JSON.parse(text).scripts ?? {})
    .flatMap(([nume, comanda]) => caiDinText(String(comanda)).map(cale => ({ lista: `package.json › ${nume}`, cale })))
}

function dinWorkflows(root) {
  const dir = path.join(root, '.github/workflows')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(n => /\.ya?ml$/u.test(n)).sort().flatMap(nume =>
    caiDinText(faraComentariiYaml(readFileSync(path.join(dir, nume), 'utf8')))
      .map(cale => ({ lista: `.github/workflows/${nume}`, cale })))
}

function dinHarness(root) {
  const cale = 'tests/codevalanche-rust-satellite-harness.test.mts'
  const text = citeste(root, cale)
  if (text === null) return []
  const out = []
  // Harta uneltelor obligatorii: `const tools = { "id": "tests/...", ... }`.
  for (const bloc of text.matchAll(/const tools = \{([\s\S]*?)\n\s*\}/gu)) {
    for (const c of caiDinText(bloc[1])) out.push({ lista: `${cale} › uneltele obligatorii`, cale: c })
  }
  // Fișierul pe care testul îl citește drept consumator al uneltei terminalului.
  for (const m of text.matchAll(/\? "((?:tests)\/[^"]+\.test\.m[jt]s)" : file/gu)) out.push({ lista: `${cale} › consumatorul terminalului`, cale: m[1] })
  // Suita rulată ca proces copil, după "--test-concurrency=1".
  for (const m of text.matchAll(/"--test-concurrency=1",\s*"([^"]+)"/gu)) {
    for (const c of caiDinText(`"${m[1]}"`)) out.push({ lista: `${cale} › rularea copil`, cale: c })
  }
  return out
}

function dinFeatureContracts(root) {
  const cale = 'tests/super-regression/manifest/feature-contracts.json'
  const text = citeste(root, cale)
  if (text === null) return []
  const out = []
  const umbla = v => {
    if (typeof v === 'string') { for (const c of caiDinText(v)) out.push({ lista: cale, cale: c }) }
    else if (Array.isArray(v)) v.forEach(umbla)
    else if (v && typeof v === 'object') Object.values(v).forEach(umbla)
  }
  umbla(JSON.parse(text))
  return out
}

/** Fișierele de produs numite de contracte: proprietarul și sursele fiecăruia. */
export function surse(root = repoImplicit) {
  const cale = 'tests/super-regression/manifest/feature-contracts.json'
  const text = citeste(root, cale)
  if (text === null) return []
  return (JSON.parse(text).contracts ?? []).flatMap(c => [
    ...(typeof c.owner === 'string' ? [{ lista: `${cale} › ${c.id} owner`, cale: c.owner }] : []),
    ...(Array.isArray(c.sourcePaths) ? c.sourcePaths : []).map(s => ({ lista: `${cale} › ${c.id} sourcePaths`, cale: s })),
  ])
}

function dinPlatformMatrix(root) {
  const cale = 'scripts/test-platform-matrix.mjs'
  const text = citeste(root, cale)
  if (text === null) return []
  const bloc = text.match(/const files = \[([\s\S]*?)\n\]/u)
  const extra = [...text.matchAll(/files\.push\(([\s\S]*?)\)/gu)].map(m => m[1]).join('\n')
  return caiDinText(`${bloc?.[1] ?? ''}\n${extra}`).map(c => ({ lista: cale, cale: c }))
}

/** Toate numele de fișiere de test din liste, cu lista care le numește. */
export function teste(root = repoImplicit) {
  return [dinSuite, dinPackage, dinWorkflows, dinHarness, dinFeatureContracts, dinPlatformMatrix].flatMap(f => f(root))
}

function exista(root, cale) {
  if (/[*?[]/u.test(cale)) return globSync(cale, { cwd: root }).length > 0
  return existsSync(path.join(root, cale))
}

/** Numele care nu duc la niciun fișier (sau șabloanele care nu prind niciun fișier). */
export function lipsa(root = repoImplicit) {
  const vazute = new Set()
  return [...teste(root), ...surse(root)].filter(({ lista, cale }) => {
    const cheie = `${lista}\0${cale}`
    if (vazute.has(cheie)) return false
    vazute.add(cheie)
    return !exista(root, cale)
  })
}

function main(argv) {
  if (argv.length) throw new Error('Utilizare: teste-numite.mjs')
  const toate = [...teste(repoImplicit), ...surse(repoImplicit)]
  const lipsesc = lipsa(repoImplicit)
  for (const { lista, cale } of lipsesc) console.log(`OPRIT lipsește ${cale} (numit de ${lista})`)
  console.log(`${lipsesc.length ? 'ROȘU' : 'VERDE'} teste și surse numite · ${toate.length} nume în liste · ${lipsesc.length} lipsă`)
  return lipsesc.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
