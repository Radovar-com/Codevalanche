import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { directEnvironmentOccurrences, repositoryFiles } from './inventory.mjs'

// An exception allows a file its old number of direct reads. Keying it by the
// file's bytes made every unrelated edit look like a new read; the count still
// catches a new read and only ever goes down.
export function exceptionFor(file, source) {
  return { file, occurrences: directEnvironmentOccurrences(file, source).length }
}

export function configurationWarnings({ files, documentedScripts, exceptions, priorExceptions = exceptions, npmScripts = {}, documentedCommands = [] }) {
  const warnings = [], documented = new Set(documentedScripts), baseline = new Map(), allowed = new Map(priorExceptions.map(entry => [entry.file, entry.occurrences])), seen = new Set()
  const add = (code, file, line, message) => warnings.push({ code, file, line, message: `${file}:${line}: ${message}` })
  for (const entry of exceptions) {
    if (seen.has(entry.file)) add('exception-duplicate', entry.file, 1, 'Excepția este duplicată — eliminați intrarea repetată.')
    seen.add(entry.file)
    if (!allowed.has(entry.file) || entry.occurrences > allowed.get(entry.file)) add('exception-added', entry.file, 1, 'Excepția extinde lista istorică — eliminați intrarea nouă și migrați accesările mediului.')
    else baseline.set(entry.file, entry.occurrences)
  }
  for (const [file, source] of files) {
    if (file.startsWith('lib/config/') || !/\.[cm]?[jt]sx?$/u.test(file)) continue
    const allOccurrences = directEnvironmentOccurrences(file, source)
    const reads = allOccurrences.filter(entry => entry.access !== 'write'), allowance = baseline.get(file) ?? 0
    if (baseline.has(file) && allOccurrences.length < allowance) add('exception-stale', file, 1, `Excepția permite ${allowance} accesări, dar fișierul mai are ${allOccurrences.length} — scădeți numărul din lista de excepții.`)
    if (reads.length && allOccurrences.length > allowance) {
      const extra = allOccurrences.length - allowance
      add('direct-env', file, reads[Math.min(reads.length - 1, allowance)].line, `${extra} accesări directe ale mediului în afara configurației — folosiți getEnvironment() din lib/config/environment.ts sau păstrați citirea rezervată pentru lotul responsabil.`)
    }
  }
  for (const [file] of files) if (file.startsWith('scripts/') && !documented.has(file)) add('undocumented-script', file, 1, 'Scriptul lipsește din inventarul documentat — rulați npm run build:configuration și descrieți utilizarea în scripts/configuration/script-notes.json.')
  const commands = new Map(documentedCommands.map(entry => [entry.name, entry.command]))
  for (const [name, command] of Object.entries(npmScripts)) if (commands.get(name) !== command) add('undocumented-command', 'package.json', 1, `Comanda npm ${name} lipsește din inventar sau execută altceva — rulați npm run build:configuration și documentați utilizarea ei.`)
  for (const entry of exceptions) if (!files.has(entry.file)) add('exception-stale', entry.file, 1, 'Fișierul exceptat nu mai există — eliminați intrarea din lista de excepții.')
  return { exitCode: 0, warnings }
}

function inspectConfiguration(root) {
  const inventory = JSON.parse(readFileSync(path.join(root, 'scripts/configuration/inventory.json'), 'utf8'))
  const exceptions = JSON.parse(readFileSync(path.join(root, 'scripts/configuration/exceptions.json'), 'utf8'))
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
  const base = git(['merge-base', 'origin/main', 'HEAD']).trim()
  let priorExceptions
  try { priorExceptions = JSON.parse(git(['show', `${base}:scripts/configuration/exceptions.json`])) }
  catch { priorExceptions = JSON.parse(readFileSync(path.join(root, 'audit/ASTRA-114-initial-exceptions.json'), 'utf8')) }
  const files = new Map(repositoryFiles(root).filter(file => /\.[cm]?[jt]sx?$/u.test(file) || file.startsWith('scripts/')).map(file => {
    try { return [file, readFileSync(path.join(root, file), 'utf8')] } catch { return [file, ''] }
  }))
  const npmScripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts
  const result = configurationWarnings({ files, documentedScripts: inventory.scripts.map(script => script.file), exceptions, priorExceptions, npmScripts, documentedCommands: inventory.commands })
  for (const warning of result.warnings) console.warn(`AVERTISMENT ${warning.message}`)
  console.log(`Configurare: ${result.warnings.length} avertismente; ${exceptions.length} excepții vechi; nicio blocare nouă.`)
  return result
}

export function runCheck(root) {
  try { return inspectConfiguration(root) }
  catch (error) {
    const reason = ['ENOENT', 'EACCES', 'EPERM'].includes(error.code) ? error.code : error instanceof SyntaxError ? 'JSON_INVALID' : 'INPUT_UNAVAILABLE'
    const message = `scripts/configuration/inventory.json:1: Verificatorul nu și-a putut citi intrările (${reason}) — regenerați inventarul cu npm run build:configuration și restaurați excepțiile și referința origin/main din Git.`
    console.warn(`AVERTISMENT ${message}`)
    return { exitCode: 0, warnings: [{ code: 'inventory-unavailable', file: 'scripts/configuration/inventory.json', line: 1, message }] }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCheck(path.resolve(fileURLToPath(new URL('../../', import.meta.url))))
