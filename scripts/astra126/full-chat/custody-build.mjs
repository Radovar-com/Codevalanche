/** Measurement builds stay outside the application tracing root. */
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
export function measurementCustodyTarget(env = process.env) {
  return env.ASTRA126_CUSTODY_TARGET_DIR ? path.resolve(env.ASTRA126_CUSTODY_TARGET_DIR) : path.join(os.tmpdir(), 'codevalanche-astra126-custody-target')
}
export function measurementCustodyExecutable(env = process.env) {
  return path.join(measurementCustodyTarget(env), 'release', 'astra126-custody-probe' + (process.platform === 'win32' ? '.exe' : ''))
}
export function ensureMeasurementCustodyProbe(env = process.env) {
  execFileSync('cargo', ['+1.100.1', 'build', '--release', '--locked', '--manifest-path', path.resolve('scripts/astra126/full-chat/custody-probe/Cargo.toml')], { env: { ...process.env, ...env, CARGO_TARGET_DIR: measurementCustodyTarget(env) }, stdio: 'pipe', timeout: 120000 })
  return measurementCustodyExecutable(env)
}
