import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readVerificationScripts, verificationNpmArgs } from './verification-suites.mjs'

export function runBatches(root, names) {
  if (!names.length || names.some(name => !/^[\w:.-]+$/u.test(name))) {
    throw new Error('Lista loturilor de verificare este goală sau invalidă.')
  }
  const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts ?? {}
  const suites = readVerificationScripts(root, scripts)
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  let failed = false
  for (const name of names) {
    if (!Object.hasOwn(suites, name)) {
      console.error(`Suită necunoscută: ${name}`)
      failed = true
      continue
    }
    const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', verificationNpmArgs(scripts, name), {
      cwd: root, env, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32',
    })
    if (result.error) console.error(result.error.message)
    if (result.status !== 0) failed = true
  }
  return failed ? 1 : 0
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runBatches(path.resolve(import.meta.dirname, '../..'), process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
