import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bazaRebazata } from './gard-nou.mjs'

const booleanHookPattern = String.raw`useState(<boolean>)?\((true|false)\)|useState<boolean>\(`
export const statesRegistryFile = 'scripts/disciplina/garduri/stari-react.json'

const productExtensions = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|rs)$/u
const excludedFiles = /(?:\.(?:test|spec)\.|(?:^|_)tests\.rs$|\.d\.ts$|\.min\.js$)/u
const excludedRootDirectories = new Set([
  'scripts', 'docs', '.github', 'audit', 'evidence', 'benchmarks',
  'teste', '_handoffs', 'wiki', 'config', 'examples', 'skills',
])
const excludedDirectories = new Set([
  'node_modules', 'dist', '.next', 'target', 'build', 'out',
  'test', 'tests', '__tests__', 'e2e', 'fixtures', 'generated', 'vendor',
])
const booleanHook = new RegExp(booleanHookPattern, 'gu')

function productFile(file) {
  const parts = file.split('/')
  const name = parts.pop()
  return productExtensions.test(name) && !excludedFiles.test(name)
    && !excludedRootDirectories.has(parts[0])
    && !parts.some(directory => excludedDirectories.has(directory) || directory.startsWith('third-party'))
}

function git(repo, args, input) {
  return execFileSync('git', args, { cwd: repo, input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
}

function productEntries(repo, revision) {
  const args = revision ? ['ls-tree', '-r', '-z', revision] : ['ls-files', '--cached', '--stage', '-z']
  return git(repo, args).toString('utf8').split('\0').filter(Boolean).flatMap(entry => {
    const tab = entry.indexOf('\t')
    const [mode, first, second] = entry.slice(0, tab).split(' ')
    const file = entry.slice(tab + 1)
    if (!productFile(file) || !['100644', '100755'].includes(mode)) return []
    if (!revision && second !== '0') throw new Error('Unmerged product file: ' + file)
    return [{ file, object: revision ? second : first }]
  })
}

function* sourcesFromCommit(repo, entries) {
  if (!entries.length) return
  const buffer = git(repo, ['cat-file', '--batch'], entries.map(entry => entry.object).join('\n') + '\n')
  let offset = 0
  for (const { file, object } of entries) {
    const end = buffer.indexOf(10, offset)
    const [observed, kind, length] = buffer.toString('ascii', offset, end).split(' ')
    const size = Number(length)
    const start = end + 1
    if (end < 0 || observed !== object || kind !== 'blob' || !Number.isSafeInteger(size) || size < 0 || buffer[start + size] !== 10) {
      throw new Error('Invalid Git blob returned for ' + file)
    }
    yield { file, content: buffer.subarray(start, start + size) }
    offset = start + size + 1
  }
  if (offset !== buffer.length) throw new Error('Unexpected trailing data in Git blob stream')
}

function* sourcesFromCheckout(repo, entries) {
  for (const { file } of entries) {
    const location = join(repo, file)
    const stat = lstatSync(location, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isFile()) throw new Error('Tracked product path is no longer a regular file: ' + file)
    yield { file, content: readFileSync(location) }
  }
}

function sourceText(content) {
  if (content[0] === 255 && content[1] === 254) return content.toString('utf16le', 2)
  if (content[0] === 254 && content[1] === 255) {
    return Buffer.from(content.subarray(2, content.length - content.length % 2)).swap16().toString('utf16le')
  }
  return content.toString('utf8')
}

export function scan(repo, revision) {
  const entries = productEntries(repo, revision)
  const sources = revision ? sourcesFromCommit(repo, entries) : sourcesFromCheckout(repo, entries)
  const matched = new Map(), binary = []
  let lines = 0, hooks = 0
  for (const { file, content } of sources) {
    // The historical ripgrep inventory excludes a source containing a NUL
    // even if the NUL occurs after its matching lines.
    const text = sourceText(content)
    if (text.includes('\0')) {
      binary.push(file)
      continue
    }
    let fileLines = 0, fileHooks = 0
    for (const line of text.split('\n')) {
      const count = [...line.matchAll(booleanHook)].length
      if (count === 0) continue
      fileLines++
      fileHooks += count
    }
    if (fileLines === 0) continue
    matched.set(file, { lines: fileLines, hooks: fileHooks })
    lines += fileLines
    hooks += fileHooks
  }
  return { lines, hooks, files: Object.fromEntries([...matched.keys()].sort().map(file => [file, matched.get(file)])), binary: binary.sort() }
}

function validate(inventory) {
  if (!inventory || !inventory.files || Array.isArray(inventory.files) || !Array.isArray(inventory.binary)) {
    throw new Error('Invalid state inventory')
  }
  if (new Set(inventory.binary).size !== inventory.binary.length || inventory.binary.some(file => !productFile(file))) {
    throw new Error('Invalid binary product paths in state inventory')
  }
  const files = Object.values(inventory.files)
  for (const entry of files) {
    if (!Number.isSafeInteger(entry.lines) || !Number.isSafeInteger(entry.hooks) || entry.lines < 1 || entry.hooks < entry.lines) {
      throw new Error('Invalid state inventory counts')
    }
  }
  for (const metric of ['lines', 'hooks']) {
    if (inventory[metric] !== files.reduce((total, file) => total + file[metric], 0)) {
      throw new Error('The state inventory total does not agree with its files')
    }
  }
}

export function increases(current, previous) {
  validate(current)
  validate(previous)
  const records = []
  const toleratedBinary = new Set(previous.binary)
  for (const file of current.binary) {
    if (!toleratedBinary.has(file)) records.push({ file, metric: 'binary', before: 0, after: 1 })
  }
  for (const [file, state] of Object.entries(current.files)) {
    const limit = Object.hasOwn(previous.files, file) ? previous.files[file] : { lines: 0, hooks: 0 }
    for (const metric of ['lines', 'hooks']) {
      if (state[metric] > limit[metric]) records.push({ file, metric, before: limit[metric], after: state[metric] })
    }
  }
  return records
}

function loadInventory(buffer) {
  return JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/u, ''))
}

function resolveCommit(repo, revision) {
  return git(repo, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}']).toString('ascii').trim()
}

export function inventoryAtBase(repo, revision) {
  if (git(repo, ['rev-parse', '--is-shallow-repository']).toString('ascii').trim() !== 'false') {
    throw new Error('State registry history is incomplete in a shallow checkout')
  }
  const commit = resolveCommit(repo, revision)
  const exists = git(repo, ['ls-tree', '-z', commit, '--', statesRegistryFile]).length > 0
  if (exists) return { commit, mode: 'git-registry', inventory: loadInventory(git(repo, ['show', commit + ':' + statesRegistryFile])) }
  const adopted = git(repo, ['rev-list', '-1', '--full-history', commit, '--', statesRegistryFile]).length > 0
  if (adopted) throw new Error('State registry missing after adoption at ' + commit)
  return { commit, mode: 'git-tree-before-adoption', inventory: scan(repo, commit) }
}

export function check(repo, revision) {
  const prior = inventoryAtBase(repo, revision)
  const configured = loadInventory(readFileSync(join(repo, statesRegistryFile)))
  const measured = scan(repo)
  const raisedCeiling = increases(configured, prior.inventory)
  const exceeded = increases(measured, configured)
  const staleCeiling = increases(configured, measured)
  return { comparedWith: prior.commit, baseSource: prior.mode, raisedCeiling, exceeded, staleCeiling }
}

function main(args) {
  const option = name => {
    const index = args.indexOf(name)
    return index < 0 ? undefined : args[index + 1]
  }
  const repo = option('--repo') ?? process.cwd()
  if (args[0] === 'inventory') {
    const revision = option('--rev')
    console.log(JSON.stringify(scan(repo, revision ? resolveCommit(repo, revision) : undefined), null, 2))
    return
  }
  const base = option('--fata-de')
  if (base) {
    // Baza e starea de la care registrul a pornit din nou: plafoanele nu se compară cu ea, dar depășirile se văd.
    const result = check(repo, bazaRebazata(repo, base, 'stari-react') ? 'HEAD' : base)
    console.log(JSON.stringify(result, null, 2))
    for (const [label, entries] of [
      ['plafon ridicat față de bază', result.raisedCeiling],
      ['plafon depășit', result.exceeded],
      ['plafon neretras după reducere', result.staleCeiling],
    ]) {
      for (const { file, metric, before, after } of entries) {
        console.error(`OPRIT ${label}: ${file} (${metric}) ${before} → ${after}`)
      }
    }
    process.exitCode = result.raisedCeiling.length || result.exceeded.length || result.staleCeiling.length ? 1 : 0
    return
  }
  throw new Error('Usage: stari-react.mjs inventory [--repo <repo>] [--rev <commit>] or --fata-de <commit> [--repo <repo>]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
