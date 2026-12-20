import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { selectZone } from './test-organization.mjs'
import { buildUncoveredNodeTestInvocations } from '../test-uncovered.mjs'

export function runZone(root, zone, { spawn = spawnSync } = {}) {
  const files = selectZone(root, zone)
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const options = { cwd: root, env, stdio: 'inherit', windowsHide: true }
  const preparation = spawn(process.execPath, ['scripts/prepare-contained-fs-test-probe.mjs'], options)
  if (preparation.error) console.error(preparation.error.message)
  if (preparation.status !== 0) return 1
  let failed = false
  for (const invocation of buildUncoveredNodeTestInvocations(files)) {
    const child = spawn(invocation.command, invocation.args, options)
    if (child.error) console.error(child.error.message)
    if (child.status !== 0) failed = true
  }
  return failed ? 1 : 0
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [zone, ...extra] = process.argv.slice(2)
    if (extra.length) throw new Error('Comanda acceptă o singură zonă; folosește npm run test:zona -- modele-locale.')
    process.exitCode = runZone(path.resolve(import.meta.dirname, '../..'), zone)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
