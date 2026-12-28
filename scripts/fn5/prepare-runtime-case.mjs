// Prepares what tests/_helpers/fn5NativeRuntimeCase.mts runs and never builds itself:
// the native Runtime unit-test executable (recorded in runtime-unit-artifact.json for the
// CURRENT sources) and the pinned headless Chromium under scratchpad/fn5/browsers.
// Run it after `npm run test:prepare-native` and before any lane that contains those tests.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { recordRuntimeUnitArtifact } from './runtime-artifact.mjs'
import { getEnvironment } from '../../lib/config/environment.ts'
import { rustEnvironment } from '../rust-toolchain.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))

export function pinnedHeadlessShell(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'desktop/native/rust/browser-runtime/src/pinned-browser.json'), 'utf8'))
  const browser = manifest.browsers.find(entry => entry.name === 'chromium-headless-shell')
  const host = process.platform === 'win32' ? 'win-x64' : `${process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
  const browsers = path.join(directory, 'scratchpad', 'fn5', 'browsers')
  return { browsers, executable: path.join(browsers, `${browser.directoryName}-${browser.revision}`, browser.executables[host]) }
}

function prepareRuntimeCase(directory = root) {
  const build = spawnSync('cargo', ['test', '--locked', '--no-run', '--message-format=json', '--manifest-path', 'desktop/native/rust/browser-runtime/Cargo.toml', '--lib'],
    { cwd: directory, env: rustEnvironment(), encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] })
  if (build.error || build.status !== 0) throw build.error ?? new Error(`Could not build the native Runtime unit tests (exit ${build.status}).`)
  const log = path.join(directory, 'scratchpad', 'fn5', 'temp', 'runtime-unit-build.jsonl')
  fs.mkdirSync(path.dirname(log), { recursive: true })
  fs.writeFileSync(log, build.stdout)
  recordRuntimeUnitArtifact(directory, log)

  const shell = pinnedHeadlessShell(directory)
  if (!fs.existsSync(shell.executable)) {
    const install = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['playwright', 'install', 'chromium-headless-shell'],
      { cwd: directory, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32', env: { ...getEnvironment(), PLAYWRIGHT_BROWSERS_PATH: shell.browsers } })
    if (install.error || install.status !== 0 || !fs.existsSync(shell.executable)) throw install.error ?? new Error('Could not install the pinned headless Chromium.')
  }
  return shell
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) prepareRuntimeCase()
