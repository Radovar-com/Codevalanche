import path from 'node:path'
import { createHash } from 'node:crypto'
import { isTestProfileName } from './playlist.mjs'
import { assertInstalledExecutable, assertTestInstallReceipt, FOUR_LANES_CAPABILITY } from './installed-guard.mjs'

export function laneInstallRoot(exe, bytes, laneProfile, lane) {
  if (!lane) return laneProfile
  if (!bytes.includes(Buffer.from(FOUR_LANES_CAPABILITY))) {
    throw new Error('Executabilul nu declară suport pentru cele patru benzi.')
  }
  // A rehearsal installer may live outside the lane. Its receipt is read-only
  // and must still attest the exact installed EXE and hash.
  for (let folder = path.win32.dirname(exe); folder !== path.win32.dirname(folder); folder = path.win32.dirname(folder)) {
    const parent = path.win32.dirname(folder)
    if (path.win32.basename(folder).toLowerCase() === 'installed' && isTestProfileName(path.win32.basename(parent))) return parent
  }
  return laneProfile
}

export function assertLaneExecutableHash(bytes, expected) {
  if (expected && createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('Executabilul s-a schimbat după planificarea benzilor.')
  }
}

/** Same owner guards as InstalledApp; a preflight never becomes launch evidence. */
export function assertRunnerExecutable({ exe, bytes, profileRoot, programRoots, receipt }) {
  const roots = [...programRoots]
  const ownedInstall = path.win32.join(profileRoot, 'installed')
  if (path.win32.resolve(exe).toLowerCase().startsWith(path.win32.resolve(ownedInstall).toLowerCase() + '\\')) {
    assertTestInstallReceipt(exe, createHash('sha256').update(bytes).digest('hex'), receipt)
    roots.push(ownedInstall)
  }
  assertInstalledExecutable(exe, bytes, roots)
}
