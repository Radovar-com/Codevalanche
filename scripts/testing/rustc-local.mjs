import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'

/** From a folder without its own rust-toolchain.toml, pass rustEnvironment(). */
export function compilatorRustLocal(cwd, environment = getEnvironment()) {
  const env = { ...environment, RUSTUP_AUTO_INSTALL: '0' }
  const options = { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
  const lookup = spawnSync('rustc', ['--print', 'sysroot'], options)
  const sysroot = lookup.stdout?.trim()
  if (lookup.status !== 0 || !sysroot || !path.isAbsolute(sysroot)) {
    throw new Error('Compilatorul rustc instalat nu a putut fi găsit prin rustc --print sysroot.')
  }
  const executable = realpathSync(path.join(sysroot, 'bin', process.platform === 'win32' ? 'rustc.exe' : 'rustc'))
  const metadata = spawnSync(executable, ['--version', '--verbose'], options)
  const version = metadata.stdout?.split(/\r?\n/u)[0]
  const target = /^host: ([\w.-]+)\r?$/mu.exec(metadata.stdout ?? '')?.[1]
  if (metadata.status !== 0 || !version?.startsWith('rustc ') || !target) {
    throw new Error('Compilatorul rustc local nu a răspuns cu versiunea și ținta gazdă.')
  }
  return { executable, version, target, options }
}
