#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export function runPolicy({ root = ROOT, python = 'python3', stdio = 'inherit' } = {}) {
  const probe = spawnSync(python, ['--version'], { encoding: 'utf8', windowsHide: true })
  const version = `${probe.stdout ?? ''} ${probe.stderr ?? ''}`.match(/Python (\d+)\.(\d+)/)
  if (probe.status !== 0 || !version || Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 11)) {
    console.log('AVERTISMENT scripts/rust/run-policy.mjs:10 — Python 3.11+ lipsește, politica Rust este NERULATĂ; instalează Python 3.11+ și expune python3 în PATH.')
    return 0
  }
  for (const args of [
    ['-B', '-m', 'unittest', 'discover', '-s', 'tests/astra115', '-p', 'test_rust_policy.py', '-v'],
    ['-B', 'scripts/rust/policy.py', 'check'],
  ]) {
    const result = spawnSync(python, args, { cwd: root, stdio, windowsHide: true })
    if (result.status !== 0) console.log(`AVERTISMENT scripts/rust/run-policy.mjs:20 — Verificarea ${args.includes('unittest') ? 'testelor politicii' : 'politicii Rust'} a eșuat; repară eroarea afișată și repetă npm run ci:local -- --only=rust-policy.`)
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const pythonArg = process.argv.slice(2).find(arg => arg.startsWith('--python='))
  process.exitCode = runPolicy({ python: pythonArg?.slice('--python='.length) || 'python3' })
}
