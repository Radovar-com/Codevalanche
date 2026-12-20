import assert from 'node:assert/strict'
import test from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { measurementCustodyTarget, measurementCustodyExecutable } from '../../scripts/astra126/full-chat/custody-build.mjs'
test('measurement custody build defaults outside the checkout and respects its explicit target directory', () => {
  assert.equal(measurementCustodyTarget({}), path.join(os.tmpdir(), 'codevalanche-astra126-custody-target'))
  assert.equal(measurementCustodyExecutable({ ASTRA126_CUSTODY_TARGET_DIR: path.join(os.tmpdir(), 'custom-custody') }), path.join(os.tmpdir(), 'custom-custody', 'release', 'astra126-custody-probe' + (process.platform === 'win32' ? '.exe' : '')))
})
