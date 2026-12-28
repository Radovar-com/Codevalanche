import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { getEnvironment } from '../../lib/config/environment.ts'
import { compilatorRustLocal } from './rustc-local.mjs'
import { rustEnvironment } from '../rust-toolchain.mjs'
import { materializeGitTree } from './snapshot-git.mjs'

const bazaInghetata = 'ce8a6d083db9b3c6bedd362cfc5e878e4129d364'
const outputLimit = 8 * 1024 * 1024

function caleDeclarata(file) {
  if (!file || file.split('/').some(segment => !/^[\w.@-]+$/u.test(segment)
    || /\.$|^node_modules$|^(?:con|aux|prn|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(segment)
    || segment.toLowerCase() === '.git')) {
    throw new Error(`Cale invalidă: ${file ?? 'lipsește'}`)
  }
  return file
}

function git(repo, args) {
  return execFileSync('git', ['--no-replace-objects', ...args], { cwd: repo, maxBuffer: outputLimit })
}

function commit(repo, ref) {
  return git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString().trim()
}

function obiectGit(repo, revision, file, lipsaPermisa = false) {
  const entry = git(repo, ['ls-tree', '--full-tree', revision, '--', file]).toString()
  if (!entry && lipsaPermisa) return undefined
  const id = /^100(?:644|755) blob ([\da-f]+)\t/u.exec(entry)?.[1]
  if (!id) throw new Error(`Lipsește fișierul Git obișnuit ${file} în ${revision}`)
  return id
}

function materialize(root, file, data) {
  const destination = path.join(root, file)
  mkdirSync(path.dirname(destination), { recursive: true })
  writeFileSync(destination, data)
}

// Node invokes the reporter on its own event stream, outside the test worker.
export default async function* reporter(events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && !data.file) yield JSON.stringify({ summary: data.counts }) + '\n'
    if (type !== 'test:pass' && type !== 'test:fail') continue
    const { name, file, nesting, skip, todo, details } = data
    const error = details.error
    yield JSON.stringify({ type, name, file, nesting, skip, todo,
      failure: error?.failureType, cause: error?.cause?.code, causeName: error?.cause?.name,
      message: error?.cause?.message }) + '\n'
  }
}

function ruleazaCaz(root, file, name, format) {
  const env = { ...getEnvironment() }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const montat = format === 'mounted-chromium'
  const args = montat ? [fileURLToPath(new URL('./montate.mjs', import.meta.url)), '--caz-autonom', file, name]
    : ['--test', '--test-reporter', import.meta.url, `--test-name-pattern=^${RegExp.escape(name)}$`, '--', file]
  const lansare = spawnSync(process.execPath, args, {
    cwd: root, env, encoding: 'utf8', timeout: montat ? undefined : 120_000, maxBuffer: outputLimit,
  })
  let child = lansare
  if (montat && (lansare.status === 0 || lansare.status === 1)) {
    try { child = JSON.parse(lansare.stdout) } catch {
      return { outcome: 'invalid', reason: 'Lipsește raportul runnerului montat.' }
    }
  }
  if (child.depasit) return { outcome: 'invalid', reason: 'Termenul runnerului montat a fost depășit.' }
  if (child.error || child.signal) {
    return { outcome: 'invalid', reason: child.error?.code ?? child.error ?? child.signal }
  }
  let events
  try { events = child.stdout.trim().split('\n').map(line => JSON.parse(line)) } catch {
    return { outcome: 'invalid', reason: 'Lipsește raportul Node de test.' }
  }
  const summaries = events.filter(event => event.summary)
  const cases = events.filter(event => !event.summary)
  const counts = summaries[0]?.summary
  const selected = cases[0]
  if (summaries.length !== 1 || cases.length !== 1 || counts.tests !== 1 || counts.skipped || counts.todo
    || counts.cancelled || selected.nesting !== 0 || selected.name !== name || !selected.file
    || path.relative(root, selected.file) !== path.normalize(file) || selected.skip || selected.todo) {
    return { outcome: 'invalid', reason: 'Node nu a terminat exact cazul declarat.' }
  }
  if (child.status === 0 && counts.passed === 1 && selected.type === 'test:pass') return { outcome: 'passed' }
  if (child.status === 1 && counts.failed === 1 && selected.type === 'test:fail'
    && selected.failure === 'testCodeFailure' && selected.cause === 'ERR_ASSERTION' && selected.causeName === 'AssertionError') {
    return { outcome: 'assertion-failed', message: selected.message }
  }
  return { outcome: 'invalid', reason: selected.message ?? 'Cazul nu s-a încheiat cu o aserțiune.' }
}

function ruleazaCazRust(root, file, name, artifact, compiler) {
  const env = { ...compiler.options.env, RUST_BACKTRACE: '1' }
  delete env.RUST_TEST_NOCAPTURE
  const options = { ...compiler.options, cwd: root, env }
  const compiled = spawnSync(compiler.executable, ['--edition=2021', '--test', '--crate-name', 'cv_proba', '--target', compiler.target,
    '-C', 'debuginfo=1', '-o', artifact, path.join(root, file)], options)
  if (compiled.status !== 0) {
    return { outcome: 'invalid', reason: compiled.error || compiled.signal ? 'rust-infrastructure' : 'rust-compilation-error',
      detail: compiled.error?.code ?? compiled.signal ?? compiled.stderr?.split(/\r?\n/u).find(line => line.startsWith('error')) }
  }

  return clasificaLibtest(spawnSync(artifact, ['--exact', '--test-threads=1', '--format=pretty', name], options), name)
}

export function clasificaLibtest(child, name) {
  if (child.depasit || child.error?.code === 'ETIMEDOUT') return { outcome: 'invalid', reason: 'rust-test-timeout' }
  const text = child.stdout?.replaceAll('\r\n', '\n') ?? ''
  const lines = text.split('\n')
  const summaries = [...text.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured;/gmu)]
  if (child.error || child.signal || !summaries.length) return { outcome: 'invalid', reason: 'rust-infrastructure' }
  const [, verdict, passed, failed, ignored, measured] = summaries[0]
  if (summaries.length !== 1 || Number(passed) + Number(failed) > 1 || /^running (?:[2-9]|[1-9]\d+) tests$/mu.test(text)) {
    return { outcome: 'invalid', reason: 'rust-multiple-cases' }
  }
  if (Number(passed) + Number(failed) !== 1 || ignored !== '0' || measured !== '0' || !lines.includes('running 1 test')) {
    return { outcome: 'invalid', reason: 'rust-case-not-run' }
  }
  if (child.status === 0 && verdict === 'ok' && passed === '1' && failed === '0' && lines.includes(`test ${name} ... ok`)) {
    return { outcome: 'passed' }
  }
  if (child.status !== 101 || verdict !== 'FAILED' || passed !== '0' || failed !== '1' || !lines.includes(`test ${name} ... FAILED`)) {
    return { outcome: 'invalid', reason: 'rust-infrastructure' }
  }

  const diagnostic = text.split(`---- ${name} stdout ----\n`)[1]?.split('\nfailures:\n')[0] ?? ''
  const [panic, trace = ''] = diagnostic.split('\nstack backtrace:\n')
  const assertion = /^assertion `left (?:==|!=) right` failed[^\n]*/mu.exec(panic)?.[0]
  if (assertion && /^\s*\d+: core::panicking::assert_failed_inner\b/mu.test(trace)
    && new RegExp(`^thread '${RegExp.escape(name)}' (?:\\(\\d+\\) )?panicked at `, 'mu').test(panic)) {
    return { outcome: 'assertion-failed', message: assertion }
  }
  return { outcome: 'invalid', reason: 'rust-not-assertion' }
}

// One top-level case with explicit tracked inputs. Autonomous Chromium fixtures also use the
// current tooling's installed Playwright dependencies. All formats run with ordinary permissions.
export function probaRegresie(repo, args) {
  const { values } = parseArgs({ args, options: {
    baza: { type: 'string', default: bazaInghetata }, candidat: { type: 'string', default: 'HEAD' },
    test: { type: 'string' }, caz: { type: 'string' }, sursa: { type: 'string', multiple: true },
    format: { type: 'string', default: 'node-exact' },
    arbore: { type: 'boolean', default: false },
    'cargo-package': { type: 'string' }, 'cargo-target': { type: 'string' },
  } })
  const { format, arbore } = values
  if (!['node-exact', 'mounted-chromium', 'rustc-exact', 'cargo-exact'].includes(format)) throw new Error('Format de probă neacoperit.')
  const test = caleDeclarata(values.test)
  const name = values.caz
  const files = [...new Set((values.sursa ?? []).map(caleDeclarata))]
  const cargo = format === 'cargo-exact'
  const rust = format === 'rustc-exact' || cargo
  if (rust && (!/\.rs$/u.test(test) || !/^[a-z_]\w*(?:::[a-z_]\w*)*$/iu.test(name ?? '') || !files.length)) {
    throw new Error('Declară harnessul .rs, numele Rust exact al cazului și cel puțin un --sursa.')
  }
  if (!rust && (!/\.test\.m[jt]s$/u.test(test) || !name || !files.length)) {
    throw new Error('Declară un fișier .test.mjs sau .test.mts, numele exact al cazului și cel puțin un --sursa.')
  }
  if (cargo && (!test.startsWith('desktop/native/rust/')
    || ![values['cargo-package'], values['cargo-target']].every(value => /^[\w][\w-]*$/u.test(value ?? '')))) {
    throw new Error('Declară pachetul Cargo, ținta de integrare și testul din workspace-ul native.')
  }
  const montat = format === 'mounted-chromium'
  const arboreNode = arbore && format === 'node-exact'
  if (arbore && !montat && !arboreNode) throw new Error('Snapshotul de arbore este disponibil pentru cazuri Node și cazuri montate în Chromium.')
  if (montat && !/^tests\/.*mounted[^/]*\.test\.mts$/u.test(test)) {
    throw new Error('Cazul Chromium autonom trebuie să fie într-un fișier montat din tests/.')
  }
  const dependente = montat || arboreNode ? realpathSync(fileURLToPath(new URL('../../node_modules', import.meta.url))) : undefined
  if (new Set([...files, test].map(file => file.toLowerCase())).size !== files.length + 1) {
    throw new Error('Căile surselor și ale testului trebuie să fie distincte și pe Windows.')
  }
  const baseRef = commit(repo, values.baza)
  const candidateRef = commit(repo, values.candidat)
  const sources = files.map(file => {
    const base = obiectGit(repo, baseRef, file, arboreNode)
    // A whole tree proves a removal only when the base really held the file.
    const candidate = obiectGit(repo, candidateRef, file, arboreNode && base !== undefined)
    return { file, base, candidate }
  })
  if (sources.every(source => source.base === source.candidate)) {
    throw new Error('Sursele declarate au aceiași octeți pe bază și pe candidat.')
  }
  const testBytes = git(repo, ['cat-file', 'blob', obiectGit(repo, candidateRef, test)])
  const testSha256 = createHash('sha256').update(testBytes).digest('hex')
  const compiler = rust && !cargo ? compilatorRustLocal(repo, rustEnvironment()) : undefined
  const parent = realpathSync(tmpdir())
  const temp = mkdtempSync(path.join(parent, 'cv-proba-regresie-'))
  const snapshots = {}

  function instantaneu(side, revision) {
    const root = path.join(temp, side)
    if (cargo || arbore) snapshots[side] = materializeGitTree(repo, revision, root)
    materialize(root, test, testBytes)
    if (!cargo && !arbore) {
      for (const source of sources) materialize(root, source.file, git(repo, ['cat-file', 'blob', source[side]]))
    }
    const director = realpathSync(root)
    if (cargo) return director
    if (compiler) {
      const artifact = path.join(temp, `${side}-test${process.platform === 'win32' ? '.exe' : ''}`)
      return { revision, ...ruleazaCazRust(director, test, name, artifact, compiler) }
    }
    const link = path.join(director, 'node_modules')
    if (dependente) symlinkSync(dependente, link, 'junction')
    try { return { revision, ...ruleazaCaz(director, test, name, format) } }
    finally { if (dependente) unlinkSync(link) }
  }

  try {
    const base = instantaneu('base', baseRef)
    const candidate = instantaneu('candidate', candidateRef)
    if (cargo) {
      const worker = fileURLToPath(new URL('./proba-regresie-cargo.mjs', import.meta.url))
      const result = spawnSync(process.execPath, [worker, base, candidate, test, name,
        values['cargo-package'], values['cargo-target']], { cwd: repo, encoding: 'utf8', maxBuffer: outputLimit })
      if (result.status !== 0) throw new Error(result.stderr?.trim() || 'Executantul Cargo nu a produs o dovadă.')
      const outcomes = JSON.parse(result.stdout)
      return { proved: outcomes.base.outcome === 'assertion-failed' && outcomes.candidate.outcome === 'passed',
        format, test, name, testSha256, files, rustc: outcomes.rustc, rustTarget: outcomes.rustTarget,
        cargoPackage: values['cargo-package'], cargoTarget: values['cargo-target'], buildTargets: outcomes.buildTargets, snapshots,
        base: { revision: baseRef, ...outcomes.base }, candidate: { revision: candidateRef, ...outcomes.candidate } }
    }
    const candidateMissingSources = arboreNode ? sources.filter(source => !source.candidate).map(source => source.file) : []
    return { proved: base.outcome === 'assertion-failed' && candidate.outcome === 'passed',
      format, test, name, testSha256, files, base, candidate,
      ...(arbore ? { snapshots } : {}),
      ...(arboreNode ? { baseMissingSources: sources.filter(source => !source.base).map(source => source.file) } : {}),
      ...(candidateMissingSources.length ? { candidateMissingSources } : {}),
      ...(compiler ? { rustc: compiler.version, rustTarget: compiler.target } : {}) }
  } finally {
    if (path.relative(temp, realpathSync(temp)) !== '' || path.dirname(temp) !== parent) {
      throw new Error('Directorul temporar al probei a fost înlocuit.')
    }
    rmSync(temp, { recursive: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const rezultat = probaRegresie(process.cwd(), process.argv.slice(2))
    console.log(JSON.stringify(rezultat))
    process.exitCode = rezultat.proved ? 0 : 1
  } catch (error) {
    console.error(`OPRIT: ${error.message}`)
    process.exitCode = 1
  }
}
