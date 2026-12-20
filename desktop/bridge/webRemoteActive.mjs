import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { writeFileAtomicDurableSync } from './durable-file-io.mjs'

/** Web remote runs in the app's server process; the phone bridge runs in the
 * shell's host process. This file, beside Web remote's private state, is how
 * the bridge learns that Web remote is on and pauses old browser pairings
 * meanwhile. A crashed server leaves a dead pid behind, which counts as off. */
const FILE = 'active.json'

export function markWebRemoteActive(privateRoot, pid = process.pid) {
  writeFileAtomicDurableSync(path.join(privateRoot, FILE), JSON.stringify({ pid }), { mode: 0o600 })
}
export function clearWebRemoteActive(privateRoot) {
  rmSync(path.join(privateRoot, FILE), { force: true })
}
/** Unreadable or malformed state counts as on: the pause is a refusal that
 * old browsers keep their pairing through, so failing closed costs nothing. */
export function isWebRemoteActive(privateRoot, probe = pid => process.kill(pid, 0)) {
  let pid
  try { pid = JSON.parse(readFileSync(path.join(privateRoot, FILE), 'utf8'))?.pid }
  catch (error) { return error?.code !== 'ENOENT' }
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try { probe(pid); return true } catch (error) { return error?.code !== 'ESRCH' }
}
