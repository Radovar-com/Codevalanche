import { spawn } from 'node:child_process'
import path from 'node:path'
import { killTree } from '../scripts/canonical-gate-lib.mjs'

const repo = path.resolve(import.meta.dirname, '..')
const budgetMs = 295_000
const timeoutExit = 124

function executeStage({ command, args }, { cwd, timeoutMs }) {
  return new Promise(resolve => {
    const windows = process.platform === 'win32'
    const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: true, detached: !windows })
    let stoppedWith
    const stop = code => {
      if (stoppedWith !== undefined) return
      stoppedWith = code
      if (!windows && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
          return
        } catch { /* The process group may already have exited. */ }
      }
      killTree(child)
    }
    const interrupt = () => stop(130)
    const terminate = () => stop(143)
    const timer = setTimeout(() => stop(timeoutExit), timeoutMs)
    process.once('SIGINT', interrupt)
    process.once('SIGTERM', terminate)
    child.once('error', error => console.error(error.message))
    child.once('close', code => {
      clearTimeout(timer)
      process.removeListener('SIGINT', interrupt)
      process.removeListener('SIGTERM', terminate)
      resolve(stoppedWith ?? code ?? 1)
    })
  })
}

export async function runRapid({
  testidScript = 'teste/verifica-testid.mjs',
  runStage = executeStage,
  now = () => performance.now(),
  log = console.log,
} = {}) {
  const deadline = now() + budgetMs
  const target = path.resolve(repo, process.env.CARGO_TARGET_DIR || '.cache/playlist-rapid/cargo')
  // Coverage and quarantine are preconditions: a run that fails one of them stops there. Every other
  // stage runs even after an earlier one failed, so an early red never hides the suites after it.
  // 24 Nov 2026: the data-testid check had 21 playlist references to screens that no longer exist and
  // the migration guard was red from 22 Nov; Rapid stopped at the first, so the contracts, the mounted
  // components and the native library never ran, and one of them had been red since 15 Nov unseen.
  const preconditions = new Set(['coverage', 'quarantine'])
  const steps = [
    { id: 'testid', label: 'Verificare data-testid', command: process.execPath,
      args: [path.resolve(repo, testidScript)] },
    { id: 'coverage', label: 'Garda de acoperire a commitului', command: process.execPath,
      args: ['teste/garda-acoperire.mjs', 'HEAD^', 'HEAD'] },
    { id: 'quarantine', label: 'Registrul de carantină', command: process.execPath,
      args: ['teste/lib/carantina.mjs'] },
    { id: 'ui-migration', label: 'Garda migrării pe components/ui', command: process.execPath,
      args: ['teste/vizual/raport-migrare.mjs', '--garda'] },
    {
      id: 'contracts', label: 'Contracte JS UI ↔ Rust', command: process.execPath,
      args: ['--test', 'teste/contracte/rapid-runner.test.mjs', 'teste/contracte/routes.test.mjs',
        'teste/contracte/playlist.test.mjs', 'teste/contracte/four-lanes.test.mjs', 'teste/contracte/frozen-settings.test.mjs',
        'teste/lib/models-response.test.mts', 'teste/lib/managed-server-identity.test.mts',
        'teste/vizual/vitrina-piese.test.mjs', 'teste/vizual/relatii.test.mjs',
        'teste/drumuri/rezultat.test.mjs', 'teste/drumuri/poarta.test.mjs', 'teste/lib/adevar-verdict.test.mts', 'teste/lib/unelte-coordonator.test.mjs'],
    },
    {
      id: 'mounted', label: 'Componente montate', command: process.execPath,
      args: ['--test', '--test-concurrency=1',
        'teste/vizual/relatii/decision-mounted.test.mts', 'teste/vizual/relatii/chat-mounted.test.mts',
        'teste/vizual/relatii/activity-mounted.test.mts'],
    },
    {
      id: 'rust', label: 'Contracte native desktop-route-domains', command: 'cargo',
      cwd: path.join(repo, 'desktop', 'native', 'rust'),
      args: ['test', '--offline', '--locked', '--manifest-path', 'Cargo.toml',
        '-p', 'codevalanche-desktop-route-domains', '--lib',
        '--target-dir', target],
    },
  ]

  const failed = []
  for (const step of steps) {
    const remaining = deadline - now()
    if (remaining <= 0) {
      log('Rapid · TIMEOUT înainte de ' + step.label)
      return timeoutExit
    }
    log('Rapid · rulează ' + step.label)
    const code = await runStage(step, { cwd: step.cwd ?? repo, timeoutMs: Math.ceil(remaining) })
    if (code === timeoutExit || now() >= deadline) {
      log('Rapid · TIMEOUT în ' + step.label)
      return timeoutExit
    }
    if (code !== 0) {
      log('Rapid · FAIL · ' + step.label + ' · exit ' + code)
      if (preconditions.has(step.id)) return code
      failed.push({ label: step.label, code })
      continue
    }
    log('Rapid · PASS · ' + step.label)
  }
  if (failed.length) {
    log('Rapid · PICAT · ' + failed.map(f => f.label).join(' · '))
    return failed[0].code
  }
  return 0
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length) {
    console.error('Utilizare: node teste/run-rapid.mjs')
    process.exitCode = 1
  } else {
    process.exitCode = await runRapid()
  }
}
