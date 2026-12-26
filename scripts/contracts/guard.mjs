#!/usr/bin/env node
import ts from 'typescript'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { scanSources, trackedSources } from './inventory.mjs'
import { checkSaved, generate } from './generate-rust-boundaries.mjs'

const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24)
const sourceScope = file => /^(?:lib|app|src|components|desktop|scripts)\//.test(file) && !/(?:^|\/)(?:generated|fixtures|__tests__|tests|target|harnesses)\/|\.generated\.|\.d\.[cm]?ts$|_tests\/|_tests\.rs$/.test(file)
const ignoredExport = /^(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|runtime|dynamic|revalidate|metadata|generateMetadata|generateStaticParams|viewport|config)$/

function clones(sources) {
  const found = [], windows = new Map(), covered = new Map(), width = 120
  for (const { file, text } of sources) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text)
    const tokens = []
    while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) tokens.push({ text: scanner.getTokenText(), pos: scanner.getTokenPos() })
    const values = tokens.map(t => { let value = 0; for (let i = 0; i < t.text.length; i++) value = (Math.imul(value, 31) + t.text.charCodeAt(i)) >>> 0; return value })
    let fingerprint = 0, power = 1
    for (let i = 1; i < width; i++) power = Math.imul(power, 31) >>> 0
    for (let i = 0; i < tokens.length; i++) {
      if (i >= width) fingerprint = (fingerprint - Math.imul(values[i - width], power)) >>> 0
      fingerprint = (Math.imul(fingerprint, 31) + values[i]) >>> 0
      if (i < width - 1) continue
      const at = i - width + 1, previous = windows.get(fingerprint)
      if (!previous) { windows.set(fingerprint, { file, tokens, at, text }); continue }
      if (previous.file === file) continue
      const pair = [previous.file, file].sort().join('|')
      if (at <= (covered.get(pair) ?? -1)) continue
      if (!tokens.slice(at, i + 1).every((token, n) => token.text === previous.tokens[previous.at + n].text)) continue
      let end = i + 1
      while (end < tokens.length && previous.at + end - at < previous.tokens.length && tokens[end].text === previous.tokens[previous.at + end - at].text) end++
      if (text.slice(tokens[at].pos, tokens[end - 1].pos).split('\n').length < 20) continue
      covered.set(pair, end - 1)
      const firstLine = previous.text.slice(0, previous.tokens[previous.at].pos).split('\n').length
      const line = text.slice(0, tokens[at].pos).split('\n').length
      found.push({ id: `clone:${hash(pair + tokens.slice(at, end).map(t => t.text).join(" "))}`, kind: 'clone', locations: [{ file: previous.file, line: firstLine }, { file, line }], message: `${previous.file}:${firstLine} și ${file}:${line} copiază minimum 120 tokenuri pe 20 de linii; extrageți implementarea comună după teste de compatibilitate.` })
    }
  }
  return found
}

export function findingsFor(sources) {
  const findings = []
  const { groups } = scanSources(sources.filter(s => sourceScope(s.file)))
  for (const group of groups) {
    if (!['name', 'name-suffix', 'shape', 'schema-shape', 'literal'].includes(group.kind) && !(group.kind === 'constant' && /PROTOCOL|VERSION|FRAME|CHUNK|EVENT|CHANNEL|ROUTE/.test(group.key))) continue
    if (group.kind === 'literal' && !/^\/api\/|^(?:creator|codevalanche)[.:]/.test(group.key)) continue
    const locations = group.locations.filter(l => sourceScope(l.file))
    if (new Set(locations.map(l => l.file)).size < 2) continue
    const description = ['name', 'constant', 'literal'].includes(group.kind) ? group.key : locations.map(l => l.name).join('/')
    const identity = locations.map(l => l.name).sort().join('|')
    findings.push({ id: `contract:${hash(`${group.kind}|${identity}|${JSON.stringify([...group.differences].sort())}`)}`, kind: 'contract', locations, message: `${locations.map(l => `${l.file}:${l.line}`).join(', ')} definesc ${description} de mai multe ori${group.differences.length ? ' cu forme diferite' : ''} (BĂNUIALĂ); păstrați sursa unică și înlocuiți copiile cu reexporturi.` })
  }
  // Deliberately conservative: literal references in harnesses, scripts and tests
  // count as uses, including namespace and dynamic-import consumers.
  const wordsByFile = new Map(sources.map(s => [s.file, new Set(s.text.match(/[A-Za-z_$][\w$]*/g) ?? [])]))
  const occurrences = new Map()
  for (const words of wordsByFile.values()) for (const word of words) occurrences.set(word, (occurrences.get(word) ?? 0) + 1)
  for (const { file, text } of sources.filter(s => sourceScope(s.file) && /\.[cm]?[jt]sx?$/.test(s.file))) {
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    for (const node of ast.statements) {
      if (!node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) || node.modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) continue
      const names = ts.isVariableStatement(node) ? node.declarationList.declarations.filter(d => ts.isIdentifier(d.name)).map(d => d.name.text) : node.name && ts.isIdentifier(node.name) ? [node.name.text] : []
      for (const name of names) if (!ignoredExport.test(name) && (occurrences.get(name) ?? 0) <= 1) {
        const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
        findings.push({ id: `dead-export:${hash(`${file}:${name}`)}`, kind: 'dead-export', locations: [{ file, line, name }], message: `${file}:${line} exportă ${name} fără referințe externe detectabile (BĂNUIALĂ); verificați încărcările dinamice și harness-urile, apoi eliminați numai exportul nefolosit.` })
      }
    }
  }
  findings.push(...clones(sources.filter(s => sourceScope(s.file))))
  return findings.sort((a, b) => a.id.localeCompare(b.id))
}

const expandExceptions = entries => entries.flatMap(entry => entry.ids ? entry.ids.map(id => ({ id, kind: entry.kind, reason: entry.reason })) : [entry])
export const newFindings = (findings, exceptions) => {
  const known = new Set(expandExceptions(exceptions).map(e => e.id))
  return findings.filter(f => !known.has(f.id))
}
export function validateExceptions(current, previous) {
  const known = new Set(expandExceptions(previous).map(e => e.id)), seen = new Set(), errors = []
  for (const entry of expandExceptions(current)) {
    if (!known.has(entry.id) || !entry.reason?.trim() || seen.has(entry.id)) errors.push(`Excepția ${entry.id} este nouă, duplicată sau fără justificare; eliminați-o și reparați problema, lista poate doar să scadă.`)
    seen.add(entry.id)
  }
  return errors
}

function runGuard() {
  const start = performance.now(), sources = trackedSources(), findings = findingsFor(sources)
  const report = process.argv.find(a => a.startsWith('--report='))?.slice(9)
  if (report) writeFileSync(report, JSON.stringify(findings, null, 2) + '\n')
  const file = 'scripts/contracts/exceptions.json'
  const exceptions = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
  const messages = newFindings(findings, exceptions).map(f => f.message)
  const explicitBase = process.argv.find(arg => arg.startsWith('--fata-de='))?.slice('--fata-de='.length)
  const base = explicitBase ?? process.env.CONTRACTS_BASE ?? 'origin/main'
  try {
    const old = JSON.parse(execFileSync('git', ['show', '--end-of-options', `${base}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
    messages.push(...validateExceptions(exceptions, old))
  } catch {
    try {
      execFileSync('git', ['cat-file', '-e', '--end-of-options', `${base}^{commit}`], { stdio: 'ignore' })
      // The first introduction can have no base file, but malformed existing
      // JSON must never look like that first introduction.
      let oldText
      try { oldText = execFileSync('git', ['show', '--end-of-options', `${base}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { /* No base list in the first PR. */ }
      if (oldText !== undefined) messages.push(`Lista de excepții nu poate fi comparată cu JSON-ul din ${base}; reparați documentul înainte de aprobarea listei.`)
    } catch { messages.push(`Lista de excepții nu poate fi comparată deoarece ${base} lipsește (NERULAT); aduceți referința Git și reluați verificarea.`) }
  }
  try { for (const file of checkSaved(process.cwd())) messages.push(`${file} nu mai corespunde sursei Rust sau regenerării; rulați npm run contracts:generate și verificați diferența.`) }
  catch (error) { messages.push(`Generarea contractelor nu a putut fi verificată: ${error.message}; instalați dependențele și rulați npm run verifica:schimbarea -- --suita contracts:check.`) }
  if (existsSync('lib/generated/contracts/automation-delivery/manifest.json')) {
    try { generate(true, { timeout: 5000, offline: true }) }
    catch (error) { messages.push(`Regenerarea Rust + diff este NERULATĂ sau diferită: ${error.message.replace(/\s+/g, ' ').slice(0, 500)}; rulați npm run verifica:schimbarea -- --suita contracts:check și verificați rezultatul.`) }
  }
  for (const message of messages) console.warn(`AVERTISMENT: ${message.replace(/\s+/g, " ")}`)
  console.log(`Contracte: ${messages.length} avertismente noi, ${findings.length} constatări candidate, ${Math.round(performance.now() - start)} ms; nu blochează, numai Maintainer decide blocarea.`)
  return { messages, findings, ms: performance.now() - start }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { runGuard() } catch (error) { console.warn(`AVERTISMENT: verificarea contractelor este NERULATĂ: ${error.message}; reparați mediul și rulați npm run verifica:schimbarea -- --suita contracts:guard.`) }
}
