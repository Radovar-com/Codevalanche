import { CODEVALANCHE_TEST_ISOLATED_LOCATORS, CODEVALANCHE_TEST_ISOLATED_ROOT as temp } from '../_helpers/codevalancheTestSandboxIsolate.mts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { readWindowsEnvValue } from '../../scripts/codevalanche-desktop-build-env.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { catalog } from './fn3a-permission-tools.mts'

const generator = new URL('./fn3a-permission-tools.mts', import.meta.url)

function invoke(args: string[]) {
  // Even a regression to the old in-place generator cannot edit the checkout.
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', '--allow-fs-write=' + temp, ...args,
  ], {
    env: {
      ...CODEVALANCHE_TEST_ISOLATED_LOCATORS,
      SystemRoot: readWindowsEnvValue(getEnvironment(), 'SystemRoot'),
      TMP: temp, TEMP: temp, TMPDIR: temp,
    },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  return child.stdout
}

test('generating the TS reference writes only JSON to stdout without source write access', () => {
  const output = invoke([fileURLToPath(generator), '--generate'])
  assert.deepEqual(JSON.parse(output), catalog)
})

test('importing the reference has no generation side effects even with a caller flag', () => {
  const script = 'await import(' + JSON.stringify(generator.href) + ')'
  assert.equal(invoke(['--input-type=module', '-e', script, '--', 'caller', '--generate']), '')
})
