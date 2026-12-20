import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createBrowserTestEnvironment } from '../../scripts/fn5/run.mjs'
import { runtimeSourceFingerprint } from '../../scripts/fn5/runtime-artifact.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

/** Execute one already-built, exact native conservation case; never autobuild. */
export function runFn5NativeRuntimeCase(name: string): void {
  assert.match(name, /^[a-zA-Z0-9_:]+$/u)
  const manifest = path.join(root, 'audit/FN-5/verification/runtime-unit-artifact.json')
  assert.ok(fs.existsSync(manifest), 'Prepare the current Rust Runtime test artifact before the existing browser lane.')
  const artifact = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { executable: string; sha256: string; sourceSha256: string }
  assert.equal(runtimeSourceFingerprint(root), artifact.sourceSha256, 'Native conservation artifact is stale; rebuild its current source before verification.')
  const binary = fs.readFileSync(artifact.executable)
  assert.equal(createHash('sha256').update(binary).digest('hex'), artifact.sha256)
  const base = path.join(root, 'scratchpad/fn5/temp/native-runtime-cases')
  fs.mkdirSync(base, { recursive: true })
  const own = path.join(base, artifact.sha256)
  fs.mkdirSync(own, { recursive: true })
  assert.ok(fs.realpathSync(own).startsWith(fs.realpathSync(base) + path.sep))
  const executable = path.join(own, process.platform === 'win32' ? 'runtime-case.exe' : 'runtime-case')
  if (!fs.existsSync(executable)) fs.writeFileSync(executable, binary, { flag: 'wx', mode: 0o700 })
  assert.equal(createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), artifact.sha256)
  const environment = createBrowserTestEnvironment(root)
  const browserManifest = JSON.parse(fs.readFileSync(path.join(root, 'desktop/native/rust/browser-runtime/src/pinned-browser.json'), 'utf8'))
  const host = process.platform === 'win32' ? 'win-x64' : `${process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
  for (const [key, name] of [['FN5_CHROMIUM', 'chromium-headless-shell'], ['FN5_CHROMIUM_HEADED', 'chromium']]) {
    const browser = browserManifest.browsers.find((browser: any) => browser.name === name)
    environment[key] = path.join(root, 'scratchpad/fn5/browsers', `${browser.directoryName}-${browser.revision}`, browser.executables[host])
  }
  const result = spawnSync(executable, ['--exact', name, '--nocapture', '--test-threads=1'], { cwd: root, env: environment, windowsHide: true, timeout: 120_000, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /running 1 test/u, 'An empty filter must not pretend that the native scenario passed.')
  assert.match(result.stdout, /1 passed; 0 failed/u)
}
