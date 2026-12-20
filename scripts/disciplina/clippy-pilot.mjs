#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compilatorRustLocal } from '../testing/rustc-local.mjs'

const RUST = 'desktop/native/rust'
const SHA256 = 'codevalanche-sha256'
const PROCESS_BIRTH = 'codevalanche-process-birth'
const DURABLE_WRITER = 'codevalanche-agent-durable-writer'
const PROJECTS_LEAD = 'codevalanche-projects-lead'
const NATIVE_PROTOCOL = 'codevalanche-native-protocol'
const PREVIEW_NODE = 'codevalanche-preview-node'
const ACP_CLIENT = 'codevalanche-acp-client'
const AGENT_CONTROL = 'codevalanche-agent-control'
const PRODUCTION_LINTS = ['unwrap_used', 'expect_used', 'panic', 'todo', 'undocumented_unsafe_blocks']
const CARGO_PILOTS = new Map([
  ['--agent-control', AGENT_CONTROL],
  ['--agent-durable-writer', DURABLE_WRITER],
  ['--projects-lead', PROJECTS_LEAD],
  ['--native-protocol', NATIVE_PROTOCOL],
  ['--preview-node', PREVIEW_NODE],
  ['--acp-client', ACP_CLIENT],
  ['--cli-discovery', 'codevalanche-cli-discovery'],
  ['--codex-adapter', 'codevalanche-codex-adapter'],
  ['--download-protocol', 'codevalanche-download-protocol'],
])
const SURSE = {
  [SHA256]: `${RUST}/downloader/${SHA256}/src/lib.rs`,
  [PROCESS_BIRTH]: `${RUST}/${PROCESS_BIRTH}/src/lib.rs`,
}
export const TINTA_WINDOWS = 'x86_64-pc-windows-msvc'

export function citestePinRust(repo) {
  const text = readFileSync(path.join(repo, RUST, 'rust-toolchain.toml'), 'utf8')
  return /^channel\s*=\s*"([^"]+)"/mu.exec(text)?.[1]
}

function rezolvaDriver(repo) {
  const pin = citestePinRust(repo)
  if (!pin) throw new Error('lipsește versiunea Rust din rust-toolchain.toml.')
  const compiler = compilatorRustLocal(path.join(repo, RUST))
  if (compiler.version.split(' ')[1] !== pin) {
    throw new Error(`Clippy cere toolchain-ul Rust ${pin}; resolverul a găsit ${compiler.version}.`)
  }
  const bin = path.dirname(compiler.executable)
  const driver = realpathSync(path.join(bin, process.platform === 'win32' ? 'clippy-driver.exe' : 'clippy-driver'))
  return { pin, compiler, driver, sysroot: path.dirname(bin) }
}

function ruleaza(repo, { compiler, driver, sysroot }, { crate = SHA256, sursa = SURSE[crate], tinta = compiler.target, test = false } = {}) {
  const fel = test ? ['--test'] : ['--crate-type', 'lib']
  // Both dependency-free production crates inherit edition 2021 from their workspaces.
  // Emit metadata to discarded stdout so the gate creates neither a target tree nor an EXE.
  return spawnSync(driver, ['--sysroot', sysroot, '--crate-name', crate.replaceAll('-', '_'),
    ...fel, '--target', tinta, '--edition=2021', '--emit=metadata=-', sursa], {
    ...compiler.options, cwd: repo, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000,
  })
}

export function ruleazaClippyPilot(repo, optiuni) {
  const driver = rezolvaDriver(repo)
  return { pin: driver.pin, rezultat: ruleaza(repo, driver, optiuni) }
}

function ruleazaCargo(repo, { pin, compiler }, crate) {
  const args = [`+${pin}`, 'clippy',
    '--locked', '--offline', '--jobs', '3', '--package', crate, '--lib']
  if (crate === PROJECTS_LEAD) {
    // The native agent enables this serde_json feature through conversations.
    args.push('--features', 'serde_json/arbitrary_precision')
  }
  // Agent Control keeps its crate-local lint policy.
  if (crate !== AGENT_CONTROL) {
    args.push('--target', compiler.target, '--', '--no-deps',
      ...PRODUCTION_LINTS.flatMap(lint => ['-D', 'clippy::' + lint]))
  }
  return spawnSync('cargo', args, {
    ...compiler.options, cwd: path.join(repo, RUST), env: { ...compiler.options.env, RUSTC: compiler.executable },
    stdio: ['ignore', 'ignore', 'pipe'], timeout: 180_000,
  })
}

function verifica(repo, driver, crate, tinta) {
  const r = SURSE[crate] ? ruleaza(repo, driver, { crate, tinta }) : ruleazaCargo(repo, driver, crate)
  const nume = `Clippy ${driver.pin}: ${crate} (${tinta})`
  if (r.status !== 0) {
    const diagnostic = r.stderr?.trim()
    const motiv = r.error?.message ?? (diagnostic?.split('\n')[0] || r.signal || `ieșire ${r.status}`)
    console.error(`OPRIT: ${nume} · ${motiv}`)
    if (diagnostic) console.error(diagnostic)
    return 1
  }
  console.log(`${nume}, producție, verificare metadata verde.`)
  return 0
}

function main(repo, optiune) {
  const driver = rezolvaDriver(repo)
  const gazda = driver.compiler.target
  const cargo = CARGO_PILOTS.get(optiune)
  if (cargo) return verifica(repo, driver, cargo, gazda)
  const sha = verifica(repo, driver, SHA256, gazda)
  const processBirth = [...new Set([gazda, TINTA_WINDOWS])].map(tinta => verifica(repo, driver, PROCESS_BIRTH, tinta))
  return Math.max(sha, ...processBirth)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(fileURLToPath(new URL('../..', import.meta.url)), process.argv[2]) } catch (error) {
    console.error(`OPRIT: pilotul Clippy · ${error.message}`)
    process.exitCode = 1
  }
}
