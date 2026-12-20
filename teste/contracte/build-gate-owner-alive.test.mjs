import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { leaseOwnerAlive, processCreatedAt } from '../../scripts/codevalanche-playlist-build-gate.mjs'

// When this test process was created, as the OS reports it.
const ownCreated = () => processCreatedAt(process.pid)

test('a live build still holds the lease: its PID exists and was created before the lease began', () => {
  assert.equal(leaseOwnerAlive({ pid: process.pid, startedAt: new Date().toISOString() }), true)
})

test('a finished build whose PID Windows gave to a newer process no longer holds the lease', () => {
  const created = ownCreated()
  assert.ok(Number.isFinite(created), 'this OS must report process creation time')
  // The stale line says the lease began an hour before this process existed:
  // this process only reuses the PID, it is not that build.
  const startedAt = new Date(created - 3600_000).toISOString()
  assert.equal(leaseOwnerAlive({ pid: process.pid, startedAt }), false)
})

test('a build whose process is gone no longer holds the lease', () => {
  const child = spawnSync(process.execPath, ['-e', ''])
  assert.equal(child.status, 0)
  assert.equal(leaseOwnerAlive({ pid: child.pid, startedAt: new Date().toISOString() }), false)
})

test('when the creation time cannot be read, the lease stays held (safe side)', () => {
  const startedAt = new Date(Date.now() - 3600_000).toISOString()
  assert.equal(leaseOwnerAlive({ pid: process.pid, startedAt }, { createdAt: () => undefined }), true)
  assert.equal(leaseOwnerAlive({ pid: process.pid, startedAt }, { createdAt: () => null }), false)
  assert.equal(leaseOwnerAlive({ pid: process.pid, startedAt: 'not a date' }, { createdAt: () => Date.now() }), true)
})

test('the reported creation time is this process\'s own start', () => {
  const estimate = Date.now() - process.uptime() * 1000
  assert.ok(Math.abs(ownCreated() - estimate) < 3000)
  assert.equal(processCreatedAt(0), undefined)
})
