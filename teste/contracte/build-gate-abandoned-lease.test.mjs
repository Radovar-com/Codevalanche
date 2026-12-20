import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { reclaimAbandonedLease } from '../../scripts/codevalanche-playlist-build-gate.mjs'

const owner = (over = {}) => ({ schema: 'CODEVALANCHE_PLAYLIST_BUILD_LEASE_V1', pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString(), ...over })
function fixture(t, recorded) {
  const control = fs.mkdtempSync(path.join(os.tmpdir(), 'build-gate-abandoned-'))
  t.after(() => fs.rmSync(control, { recursive: true, force: true })) // test temp folder only
  const marker = path.join(control, 'build.lease')
  fs.mkdirSync(marker)
  if (recorded !== undefined) fs.writeFileSync(path.join(marker, 'owner.json'), typeof recorded === 'string' ? recorded : JSON.stringify(recorded))
  return { control, marker, entries: () => fs.readdirSync(control).sort() }
}

test('a lease left by a build stopped abruptly is moved aside, not deleted, when its owner is gone', t => {
  const recorded = owner()
  const { control, marker, entries } = fixture(t, recorded)
  assert.equal(reclaimAbandonedLease(marker, { alive: () => false }), true)
  assert.equal(fs.existsSync(marker), false)
  const [aside] = entries()
  assert.match(aside, /^build\.lease\.abandoned-/u)
  assert.equal(JSON.parse(fs.readFileSync(path.join(control, aside, 'owner.json'), 'utf8')).token, recorded.token)
})

test('a lease whose owner is still running stays where it is', t => {
  const { marker, entries } = fixture(t, owner())
  assert.equal(reclaimAbandonedLease(marker, { alive: () => true }), false)
  assert.deepEqual(entries(), ['build.lease'])
})

test('a lease with no readable owner stays busy (it may be a build still writing it)', t => {
  for (const recorded of [undefined, '{not json', { pid: 1, token: 'x' }]) {
    const { marker, entries } = fixture(t, recorded)
    assert.equal(reclaimAbandonedLease(marker, { alive: () => false }), false)
    assert.deepEqual(entries(), ['build.lease'])
  }
})

test('the real check: a lease recorded before this PID\'s process existed is reclaimed', t => {
  const { marker } = fixture(t, owner({ startedAt: new Date(Date.now() - process.uptime() * 1000 - 3600_000).toISOString() }))
  assert.equal(reclaimAbandonedLease(marker), true)
})

test('if another build re-took the lease between the read and the move, it is put back untouched', t => {
  const stale = owner()
  const { marker, entries } = fixture(t, stale)
  const fresh = owner()
  const alive = () => { // Simulate the other build winning in between.
    fs.writeFileSync(path.join(marker, 'owner.json'), JSON.stringify(fresh)); return false
  }
  assert.equal(reclaimAbandonedLease(marker, { alive }), false)
  assert.deepEqual(entries(), ['build.lease'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(marker, 'owner.json'), 'utf8')).token, fresh.token)
})
