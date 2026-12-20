import { suiteCatalog } from '../testing/impact-suites.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { readChanges } from '../testing/impact-git.mjs'
import { selectie } from '../testing/doar-schimbarea.mjs'
import { readVerificationScripts } from '../testing/verification-suites.mjs'

function gitFiles(root, args) {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean) }
  catch (error) { throw new Error(`Git ${args[0]} failed: ${error.stderr?.toString().trim() || error.message}`) }
}
export function resolveGitCommit(root, revision) {
  const commit = gitFiles(root, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])[0]?.trim()
  if (!commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) throw new Error(`Invalid Git commit for ${revision}`)
  return commit
}
export function inputFiles(root) {
  return [...new Set(gitFiles(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']))].sort()
}
export function changedFiles(root, base) {
  return readChanges(root, base).files
}
export function matches(file, patterns) {
  return patterns.some(pattern => path.posix.matchesGlob(file, pattern))
}
export function rustInput(step, file) {
  return step.id === 'rust' && /(?:\.rs|(?:^|\/)Cargo\.(?:lock|toml))$/u.test(file)
}
const COMMON = ['package.json', 'package-lock.json', '.node-version', '.npmrc', 'scripts/ci/run-local-ci.mjs', 'scripts/ci/local-ci-*.mjs',
  'scripts/testing/doar-schimbarea.mjs', 'scripts/testing/impact-*.mjs', 'scripts/testing/verification-suites.*', '**/rust-toolchain*', '.cargo/**', '**/.cargo/**']
export function fingerprint(root, step, runtime) {
  const hash = createHash('sha256').update(JSON.stringify({ version: 2, runtime, step }))
  const patterns = [...COMMON, `.github/workflows/${step.workflow ?? "codevalanche-ci.yml"}`, ...(step.inputs ?? ['**'])]
  for (const file of inputFiles(root)) {
    if (!step.lane && !rustInput(step, file) && !matches(file, patterns)) continue
    hash.update(`\0${file}\0`)
    try { hash.update(createHash('sha256').update(readFileSync(path.join(root, file))).digest()) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      hash.update('<deleted>')
    }
  }
  return hash.digest('hex')
}
export function readCache(root) {
  try {
    const cache = JSON.parse(readFileSync(path.join(root, 'test-results/local-ci-cache.json'), 'utf8'))
    return cache.schema === 'codevalanche.local-ci-cache@1' && cache.entries && typeof cache.entries === 'object' && !Array.isArray(cache.entries) ? cache.entries : {}
  } catch { return {} }
}

// Use exactly the same dependency semantics as verifica:schimbarea. Resolve once
// for all selected lanes, then prove coverage separately for each lane.
export function laneImpact(root, tests, changed, cache = true) {
  const result = selectie(root, changed, { testeExplicite: tests, cache, includeRust: false })
  return lane => {
    if (result.comuna) return { full: result.comuna }
    const selected = lane.filter(file => result.teste.has(file))
    const missing = result.missingFor(selected)
    return missing.length ? { full: missing } : { selected }
  }
}

export function affectedTests(root, tests, changed) {
  const { selected } = laneImpact(root, tests, changed)(tests)
  return selected ?? tests.filter(file => existsSync(path.join(root, file)))
}

export function laneCatalog(root) {
  const files = inputFiles(root)
  const scripts = readVerificationScripts(root)
  return suiteCatalog(files, scripts)
}

export function laneTests(root, script) {
  return laneCatalog(root)(script).tests
}

export function productLockfiles(root) {
  return inputFiles(root).filter(file => (file === 'Cargo.lock' || file.endsWith('/Cargo.lock')) && !file.startsWith('tests/') && existsSync(path.join(root,file)))
}
