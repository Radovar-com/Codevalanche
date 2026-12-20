import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assertRunnerExecutable } from '../lib/report-preflight.mjs'
import { TEST_MODE_CAPABILITY } from '../lib/installed-guard.mjs'

const profileRoot = 'C:\\Users\\fixture\\AppData\\Roaming\\creator-desktop-test'
const exe = path.win32.join(profileRoot, 'installed', 'Codevalanche', 'Codevalanche.exe')
const bytes = Buffer.from(`contract only ${TEST_MODE_CAPABILITY}`)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const receipt = { schema: 'codevalanche-playlist-test-install@1', installed: true, installIdentity: 'rehearsal', exe, sha256, installerSha256: 'b'.repeat(64) }

test('owned rehearsal preflight consumes the native owner receipt without inventing launch proof', () => {
  assert.equal(assertRunnerExecutable({ exe, bytes, profileRoot, programRoots: [], receipt }), undefined)
})

test('missing/mismatched rehearsal receipt, source paths and old markerless Programs exe remain refused', () => {
  for (const changed of [undefined, { ...receipt, installed: false }, { ...receipt, sha256: 'c'.repeat(64) }, { ...receipt, installIdentity: 'production' }]) {
    assert.throws(() => assertRunnerExecutable({ exe, bytes, profileRoot, programRoots: [], receipt: changed }))
  }
  assert.throws(() => assertRunnerExecutable({ exe: path.win32.join(profileRoot, 'live', 'Codevalanche.exe'), bytes, profileRoot, programRoots: [], receipt }))
  assert.throws(() => assertRunnerExecutable({ exe: 'C:\\Programs\\Codevalanche\\Codevalanche.exe', bytes: Buffer.from('old executable fixture'), profileRoot, programRoots: ['C:\\Programs'] }))
})
