import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolateCodevalancheTestLaneProfileEnvironment } from '../codevalanche-e2e-profile-isolation.mjs'
import { ruleazaProcesTest } from './montate.mjs'
import { clasificaLibtest } from './proba-regresie.mjs'
import { compilatorRustLocal } from './rustc-local.mjs'

function primulDiagnosticCargo(result) {
  for (const line of result.stdout?.split('\n') ?? []) {
    if (!line.trimStart().startsWith('{')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const message = event?.message
    if (event?.reason !== 'compiler-message' || message?.level !== 'error' || typeof message.message !== 'string') continue
    const span = message.spans?.find(span => span.is_primary)
    const location = span ? `(${span.file_name}:${span.line_start}:${span.column_start})` : ''
    return [message.code?.code, message.message.slice(0, 300), location].filter(Boolean).join(' ')
  }
  return result.text?.split(/\r?\n/u).find(line => line.startsWith('error:'))?.slice(0, 300)
}

export function artefactCargo(result, { test, target, buildRoot }) {
  if (result.depasit) return { outcome: 'invalid', reason: 'rust-cargo-timeout' }
  if (result.error || result.signal) return { outcome: 'invalid', reason: 'rust-infrastructure' }
  if (result.status !== 0) return { outcome: 'invalid', reason: 'rust-compilation-error',
    detail: primulDiagnosticCargo(result) }
  let messages
  try { messages = result.stdout.trim().split('\n').map(line => JSON.parse(line)) } catch {
    return { outcome: 'invalid', reason: 'rust-cargo-invalid-report' }
  }
  const completed = messages.filter(message => message.reason === 'build-finished')
  const artifacts = messages.filter(message => message.reason === 'compiler-artifact' && message.profile?.test === true
    && message.target?.kind?.includes('test') && message.target.name === target
    && message.target.src_path && path.relative(test, message.target.src_path) === '')
  if (completed.length !== 1 || completed[0].success !== true || artifacts.length !== 1
    || !artifacts[0].executable || !path.isAbsolute(artifacts[0].executable)) {
    return { outcome: 'invalid', reason: 'rust-cargo-artifact-not-exact' }
  }
  let executable
  try { executable = realpathSync(artifacts[0].executable) } catch {
    return { outcome: 'invalid', reason: 'rust-infrastructure' }
  }
  const relative = path.relative(buildRoot, executable)
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
    return { outcome: 'invalid', reason: 'rust-cargo-artifact-not-exact' }
  }
  return { executable }
}

export function directoareCargo(root) {
  mkdirSync(root, { recursive: true })
  // Cargo fingerprints can be workspace-relative. Neither revision may see artifacts from the other.
  const proof = mkdtempSync(path.join(realpathSync(root), 'c56-cargo-proof-'))
  const base = path.join(proof, 'base')
  const candidate = path.join(proof, 'candidate')
  mkdirSync(base)
  mkdirSync(candidate)
  return { base, candidate }
}

async function ruleaza(root, file, name, pkg, target, compiler, cargo, buildRoot) {
  const fixtureRoot = path.join(root, 'fn3-cargo-proof')
  mkdirSync(fixtureRoot)
  const env = { ...compiler.options.env, RUSTC: compiler.executable, RUST_BACKTRACE: '1',
    CARGO_INCREMENTAL: '0', CARGO_TARGET_DIR: buildRoot, FN3_TEST_ROOT: fixtureRoot }
  delete env.RUST_TEST_NOCAPTURE
  delete env.RUSTC_WRAPPER
  delete env.RUSTC_WORKSPACE_WRAPPER
  isolateCodevalancheTestLaneProfileEnvironment(env, { isolatedRoot: fixtureRoot })
  const manifest = path.join(root, 'desktop/native/rust/Cargo.toml')
  const built = await ruleazaProcesTest(cargo, ['test', '--manifest-path', manifest, '--locked', '--offline',
    '--package', pkg, '--test', target, '--no-run', '--message-format=json', '--jobs', '3', '--target', compiler.target,
  ], { cwd: path.dirname(manifest), env, timeout: 1_200_000, killTree: true })
  const artifact = artefactCargo(built, { test: path.join(root, file), target, buildRoot })
  if (!artifact.executable) return artifact
  const result = await ruleazaProcesTest(artifact.executable, ['--exact', '--test-threads=1', '--format=pretty', name],
    { cwd: path.dirname(manifest), env, timeout: 120_000, killTree: true })
  return clasificaLibtest(result, name)
}

async function main([base, candidate, file, name, pkg, target]) {
  const workspace = root => path.join(root, 'desktop/native/rust')
  const toolchain = root => readFileSync(path.join(workspace(root), 'rust-toolchain.toml'))
  if (!toolchain(base).equals(toolchain(candidate))) throw new Error('Snapshoturile cer toolchain-uri Rust diferite.')
  const compiler = compilatorRustLocal(workspace(base))
  const cargo = realpathSync(path.join(path.dirname(compiler.executable), process.platform === 'win32' ? 'cargo.exe' : 'cargo'))
  const configured = compiler.options.env.CARGO_TARGET_DIR
  if (configured && !path.isAbsolute(configured)) throw new Error('CARGO_TARGET_DIR pentru probă trebuie să fie absolut.')
  const output = configured || path.join(path.dirname(base), 'cargo-target')
  const buildTargets = directoareCargo(output)
  const red = await ruleaza(base, file, name, pkg, target, compiler, cargo, buildTargets.base)
  const green = await ruleaza(candidate, file, name, pkg, target, compiler, cargo, buildTargets.candidate)
  console.log(JSON.stringify({ base: red, candidate: green, rustc: compiler.version, rustTarget: compiler.target, buildTargets }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)) } catch (error) {
    console.error(`OPRIT: ${error.message}`)
    process.exitCode = 1
  }
}
