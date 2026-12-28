#!/usr/bin/env node
// The architecture gate: layers, public zone entries, runtime loops, Rust crate layers.
//
//   node scripts/architecture/check.mjs [--full] [--prune] [--fata-de <commit>] [--inventar]
//
// It STOPS (exit 1), it does not only warn. Since 28 Nov 2026 (S2):
//   - a finding that is not on scripts/architecture/exceptions.json stops;
//   - the exception list may only shrink throughout Git history and against the working-tree
//     reference (HEAD or --fata-de); a retired exception also stops the gate.
//   - a runtime loop that is not on scripts/disciplina/garduri/bucle.json stops, and so does a
//     count above its `maxim`;
//   - a graph that could not be read whole (cargo metadata failed, an unresolved local import) stops.
// What disappeared is a note: --prune shortens both lists (never lengthens them).
// --inventar checks the inventory and refreshes the ledger only when its exception list shrinks.
//
// Every stop is printed as an "AVERTISMENT ..." line too, so the gate's list
// (scripts/disciplina/garduri/arhitectura.json, empty) refuses it as well.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { cruise } from 'dependency-cruiser'
import config from '../../.dependency-cruiser.cjs'
import { findings, rustFindings, architectureSource, prunePlan, publicOwners, runtimeLoops, gateVerdict, auditBaseline } from './policy.mjs'
import { rustEnvironment } from '../rust-toolchain.mjs'
import { reperInregistrat, verificaIstoriculListei } from '../disciplina/gard-nou.mjs'

const argv = process.argv.slice(2)
const start = performance.now(), full = argv.includes('--full'), out = 'test-results/astra108'
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
const baselineFile = 'scripts/architecture/exceptions.json'
const retiredFile = 'scripts/architecture/retired-exceptions.json'
const loopsFile = 'scripts/disciplina/garduri/bucle.json'
// The exception ledger has only shrunk since the architecture gate stabilized at 611 findings.
// Read from d5b4b00cdf on (coordinator, execution 36): that commit moved the model catalog out of
// AgentChatContainer.tsx unchanged, so its one public-entry import was renamed, not added.
// A later restart registered in config/rebazari-liste.json for 'arhitectura' takes its place.
const initialLedger = 'd5b4b00cdfb3e08460ec5561ab836b83e10370a9'
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const asCounts = ids => Object.fromEntries(ids.map(id => [id, 1]))
const referenceRev = opt('fata-de') ?? 'HEAD'
const inventory = argv.includes('--inventar')
const prune = argv.includes('--prune')
let baseline, reference, retired
function rejectLedger(message) {
 const detail = 'registrul de excepții al arhitecturii: ' + message
 console.error('AVERTISMENT ' + detail)
 console.error('OPRIT ' + detail)
 process.exit(1)
}
try {
 baseline = readJson(baselineFile)
 retired = existsSync(retiredFile) ? readJson(retiredFile) : []
 const ledgerReference = verificaIstoriculListei({
  repo: process.cwd(), cale: baselineFile, lista: asCounts(baseline),
  baza: referenceRev, initiala: reperInregistrat(process.cwd(), 'arhitectura', baselineFile) ?? initialLedger, limite: asCounts, reperInitialPentruBaza: true,
 })
 reference = JSON.parse(execFileSync('git', ['show', '--end-of-options', ledgerReference + ':' + baselineFile],
  { encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'ignore'] }))
 const problems = auditBaseline(baseline, reference, retired)
 if (problems.length) rejectLedger(problems.join('\n'))
} catch (error) { rejectLedger(error.message) }

mkdirSync(out, { recursive: true })
const files = [...new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 32 << 20 }).split('\0'))].filter(f => f && existsSync(f))
const inputs = files.filter(f => /\.[cm]?tsx?$/u.test(f) && !/\.d\.[cm]?ts$/u.test(f) && (full || architectureSource(f)) && !/(^|\/)(node_modules|target|scratchpad|test-results)\//u.test(f))
const { output } = await cruise(inputs, { ...config.options, outputType: 'json', ruleSet: { forbidden: config.forbidden }, validate: false })
const graph = JSON.parse(output), tsSeconds = (performance.now() - start) / 1000
const metadataErrors = [], crates = new Map()
const manifests = files.filter(f => f.endsWith('/Cargo.toml') && (full || f.startsWith('desktop/')))
// Every manifest is visited; no-deps is offline and still includes all declared path edges.
for (const file of manifests) {
  if ([...crates.values()].some(c => c.file === file)) continue
  const child = spawnSync('cargo', ['metadata', '--offline', '--no-deps', '--format-version', '1', '--manifest-path', file], { env: rustEnvironment(), encoding: 'utf8', maxBuffer: 32 << 20, timeout: 15000 })
  if (child.status !== 0) { metadataErrors.push({ file, reason: (child.error?.message ?? child.stderr).trim() }); continue }
  const meta = JSON.parse(child.stdout)
  for (const pkg of meta.packages) {
    const manifest = path.relative(process.cwd(), pkg.manifest_path).replaceAll('\\', '/')
    if (!manifests.includes(manifest)) continue
    crates.set(pkg.name, { name: pkg.name, file: manifest, dependencies: pkg.dependencies.filter(d => d.path && d.kind !== 'dev').map(d => d.name).sort() })
  }
}
const actual = [...findings(graph.modules), ...rustFindings([...crates.values()])].map(f => {
  const text = existsSync(f.from) ? readFileSync(f.from, 'utf8') : ''
  const needle = f.module ?? path.basename(path.dirname(f.to))
  const line = text.split('\n').findIndex(l => l.includes(needle)) + 1
  return { ...f, line: line || 1, severity: 'OPRIT', certainty: ['ui-to-server', 'base-to-product', 'rust-layer'].includes(f.rule) ? 'BĂNUIALĂ' : 'CONFIRMAT static' }
})
const loops = runtimeLoops(graph.modules)
let allowedLoops = existsSync(loopsFile) ? readJson(loopsFile) : { maxim: 0, permise: [] }
const unresolvedLocal = graph.modules.filter(m => architectureSource(m.source)).flatMap(m => m.dependencies.filter(d => d.couldNotResolve && /^(?:@\/|\.)/u.test(d.module)).map(d => ({ from: m.source, module: d.module })))
const complete = metadataErrors.length === 0 && unresolvedLocal.length === 0
if (inventory) {
 if (!complete) rejectLedger('inventarul cere un graf complet; reparați erorile metadata/import înainte.')
 const observed = [...new Set(actual.map(f => f.id))]
 const problems = auditBaseline(observed, baseline, retired)
 if (problems.length) rejectLedger(problems.join('\n'))
}
if (inventory || prune) {
  const plan = prunePlan(actual, baseline, retired, complete)
  if (plan.skipped) console.log('NOTĂ prune: graful este incomplet; reparați erorile metadata/import înainte de eliminarea excepțiilor.')
  else {
    baseline = plan.baseline; retired = plan.retired
    writeFileSync(baselineFile, JSON.stringify(baseline, null, 2) + '\n'); writeFileSync(retiredFile, JSON.stringify(retired, null, 2) + '\n')
    if (prune) {
      const permise = allowedLoops.permise.filter(loop => loops.includes(loop))
      allowedLoops = { ...allowedLoops, maxim: Math.min(allowedLoops.maxim, permise.length), permise }
      writeFileSync(loopsFile, JSON.stringify(allowedLoops, null, 1) + '\n')
    }
  }
}
const verdict = gateVerdict({ actual, baseline, reference, retired, loops, allowedLoops, metadataErrors, unresolvedLocal })
const counts = {}
for (const f of actual) counts[f.rule] = (counts[f.rule] ?? 0) + 1
const report = { tsSeconds: Math.round(tsSeconds * 100) / 100, rustSeconds: Math.round(((performance.now() - start) / 1000 - tsSeconds) * 100) / 100, mode: full ? 'all-ts-and-rust' : 'product', tsEntries: inputs.length, modules: graph.modules.filter(m => !m.source.startsWith('node_modules/')).length, dependencies: graph.modules.reduce((n, m) => n + m.dependencies.length, 0), crates: crates.size, crateEdges: [...crates.values()].reduce((n, c) => n + c.dependencies.length, 0), metadataErrors, unresolvedLocal, counts, loops, publicOwners: publicOwners(graph.modules), exceptions: baseline.length, stops: verdict.stops, notes: verdict.notes, newFindings: verdict.comparison.newFindings, staleExceptions: verdict.comparison.stale, seconds: Math.round((performance.now() - start) / 10) / 100 }
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2) + '\n')
writeFileSync(`${out}/findings.json`, JSON.stringify(actual, null, 2) + '\n')
writeFileSync(`${out}/rust-graph.json`, JSON.stringify([...crates.values()], null, 2) + '\n')
if (full) writeFileSync(`${out}/ts-graph.json.gz`, gzipSync(JSON.stringify(graph)))
for (const stop of verdict.stops) console.log(`AVERTISMENT ${stop}.`)
for (const stop of verdict.stops) console.log(`OPRIT ${stop}.`)
for (const note of verdict.notes) console.log(`NOTĂ ${note}.`)
console.log(`Arhitectura: ${inputs.length} intrări TS, ${crates.size} crate-uri, ${actual.length} abateri (${baseline.length} pe lista de excepții), ${loops.length} bucle la rulare (plafon ${allowedLoops.maxim}), ${verdict.stops.length} opriri, ${report.seconds}s; detalii în ${out}/report.json.`)
process.exitCode = verdict.stops.length ? 1 : 0
