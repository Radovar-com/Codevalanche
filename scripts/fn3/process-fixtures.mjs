// Developer-only native probes. Never start a provider from the user's PATH.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { rustVersion } from '../rust-toolchain.mjs'

const suffix = process.platform === 'win32' ? '.exe' : ''
const manifest = 'desktop/native/rust/Cargo.toml'
const runtime = 'codevalanche-agent-runtime'

function run(program, args, env) {
  const result = spawnSync(program, [`+${rustVersion()}`, ...args], { stdio: 'inherit', env, windowsHide: true })
  if (result.error) throw result.error
  assert.equal(result.status, 0, [program, ...args].join(' '))
}

export function withProcessFixtures({ metadata = false, examples = [] }, verify) {
  assert.equal(process.version, 'v24.24.0')
  const env = { ...getEnvironment() }
  for (const key of ['CARGO_TARGET_DIR', 'FN3_TEST_ROOT', 'FN3_NODE']) {
    assert.ok(env[key] && path.isAbsolute(env[key]), key + ' must be explicit and absolute')
  }
  if (process.platform === 'win32') {
    assert.ok(env.FN3_SYSTEM_ROOT && path.isAbsolute(env.FN3_SYSTEM_ROOT), 'FN3_SYSTEM_ROOT must be explicit')
  }
  assert.ok(fs.statSync(env.FN3_TEST_ROOT).isDirectory())
  assert.ok(fs.statSync(env.FN3_NODE).isFile())
  env.FN3_TEST_NODE = env.FN3_NODE
  const cargo = args => run('cargo', [...args, '--locked', '--offline', '--manifest-path', manifest], env)
  cargo(['build', '-p', 'codevalanche-agent-process', '--bin', 'codevalanche-agent-process-host'])
  const probes = [['FN3_ACTOR_FIXTURE', 'fn3_actor_probe'], ...examples]
  cargo(['build', '-p', runtime, ...probes.flatMap(([, name]) => ['--example', name])])
  const debug = path.join(env.CARGO_TARGET_DIR, 'debug')
  env.FN3_AGENT_HELPER = path.join(debug, 'codevalanche-agent-process-host' + suffix)
  for (const [key, name] of probes) {
    if (key) env[key] = path.join(debug, 'examples', name + suffix)
  }
  const test = args => cargo(['test', '-p', runtime, ...args])
  if (!metadata) return verify(test)
  // The fake CLI is a standalone std-only test fixture, not a shipping binary.
  const temp = fs.mkdtempDisposableSync(path.join(env.FN3_TEST_ROOT, 'metadata-cli-'))
  try {
    env.FN3_METADATA_FAKE_CLI = path.join(temp.path, 'probe' + suffix)
    run('rustc', ['--edition=2021', 'tests/fixtures/fn3-agent-runtime/desktop_metadata_fake_cli.rs',
      '-o', env.FN3_METADATA_FAKE_CLI], env)
    return verify(test)
  } finally {
    temp.remove()
  }
}

export const suites = names => names.flatMap(name => ['--test', name])
