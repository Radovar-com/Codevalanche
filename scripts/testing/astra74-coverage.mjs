import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { VERIFICATION_ENTRY } from './verification-suites.mjs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../..', import.meta.url))
const result = spawnSync(process.execPath, [
  require.resolve('c8/bin/c8.js'),
  '--all', '--extension=.ts',
  '--include=lib/**/*.ts', '--include=app/**/*.ts', '--exclude=**/*.d.ts',
  '--reporter=text', '--reporter=json-summary', '--reporter=json',
  '--reports-dir=test-results/astra-74/coverage',
  'npm', 'run', VERIFICATION_ENTRY, '--', '--suita', 'test:astra-74',
  ...process.argv.slice(2),
], { cwd: root, stdio: 'inherit' })

if (result.error) throw result.error
process.exitCode = result.status ?? 1
