import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const options = { output: 'test-results/astra131/startup', flag: '1', cases: null }
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].replace(/^--/, '')
  assert.ok(Object.hasOwn(options, key), `Unknown option: ${key}`)
  options[key] = process.argv[i + 1]
}
assert.ok(['0', '1'].includes(options.flag))
const built = spawnSync('cargo', ['+1.100.1', 'build', '--locked', '--manifest-path', 'tests/rust/astra131-ingress/Cargo.toml', '--bin', 'astra131-browser-host'], { stdio: 'inherit' })
assert.equal(built.status, 0, 'Native evidence host must compile before startup verification.')
const executable = path.resolve('tests/rust/astra131-ingress/target/debug/astra131-browser-host' + (process.platform === 'win32' ? '.exe' : ''))
const args = ['scripts/astra129/boot-evidence.mjs', '--host', executable, '--output', options.output, '--runs', '1']
if (options.cases) args.push('--cases', options.cases)
const run = spawnSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS: options.flag } })
assert.equal(run.status, 0, 'Startup must show the exact conversation through the real native proxy and production Next APIs.')
