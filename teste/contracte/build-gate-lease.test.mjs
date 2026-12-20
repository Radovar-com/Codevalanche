import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { acquireBuildLease, resolvePlaylistBuildProfile } from '../../scripts/codevalanche-playlist-build-gate.mjs'
const fixtureProfile = () => resolvePlaylistBuildProfile({ settings: null })

test('build sentinel excludes a second build and keeps its file handle open until release', () => {
  const fixtureName = `build-gate-${randomUUID()}`
  const expectedRoot = path.join(fixtureProfile(), 'control', 'contracts', fixtureName)
  let first, second
  try {
    first = acquireBuildLease({ fixtureName, settings: null })
    assert.equal(first.lockPath, path.join(expectedRoot, 'execution.lock'))
    assert.ok(fs.fstatSync(first.fd).isFile())
    assert.throws(() => acquireBuildLease({ fixtureName, settings: null }), /playlist_gate_build_busy/u)
    const fd = first.fd
    first.release()
    assert.throws(() => fs.fstatSync(fd), /EBADF/u)
    second = acquireBuildLease({ fixtureName, settings: null })
    assert.ok(fs.fstatSync(second.fd).isFile())
  } finally {
    first?.release(); second?.release()
    // Fixture only, no recursive deletion or shared runner/profile reset.
    if (fs.existsSync(path.join(expectedRoot, 'execution.lock'))) fs.unlinkSync(path.join(expectedRoot, 'execution.lock'))
    if (fs.existsSync(expectedRoot)) fs.rmdirSync(expectedRoot)
  }
})

test('yielding to P1 closes the sharing-conflict handle but retains build exclusion', () => {
  const fixtureName = `build-gate-${randomUUID()}`
  let lease
  try {
    lease = acquireBuildLease({ fixtureName, settings: null })
    const fd = lease.fd
    lease.yieldToPlaylist()
    assert.equal(lease.fd, null)
    assert.throws(() => fs.fstatSync(fd), /EBADF/u)
    assert.throws(() => acquireBuildLease({ fixtureName, settings: null }), /playlist_gate_build_busy/u)
  } finally {
    lease?.release()
    const root = path.join(fixtureProfile(), 'control', 'contracts', fixtureName)
    if (fs.existsSync(path.join(root, 'execution.lock'))) fs.unlinkSync(path.join(root, 'execution.lock'))
    if (fs.existsSync(root)) fs.rmdirSync(root)
  }
})

test('a fixture name cannot escape the fixed test profile', () => {
  for (const fixtureName of ['../../creator-desktop', 'C:\\elsewhere', '../x', '']) {
    assert.throws(() => acquireBuildLease({ fixtureName, settings: null }), /playlist_gate_/u)
  }
})

test('exit cleanup keeps the descriptor alive and PID metadata excludes another build until process exit', () => {
  const fixtureName = `build-gate-${randomUUID()}`
  const root = path.join(fixtureProfile(), 'control', 'contracts', fixtureName)
  let lease, fd
  try {
    lease = acquireBuildLease({ fixtureName, settings: null }); fd = lease.fd
    lease.release({ processExiting: true })
    assert.ok(fs.fstatSync(fd).isFile())
    assert.throws(() => acquireBuildLease({ fixtureName, settings: null }), /playlist_gate_build_busy/u)
  } finally {
    // The real process exit closes this handle. Here only the contract-owned
    // handle is closed so the test process can continue without leaking it.
    if (fd !== undefined) fs.closeSync(fd)
    if (fs.existsSync(path.join(root, 'execution.lock'))) fs.unlinkSync(path.join(root, 'execution.lock'))
    if (fs.existsSync(root)) fs.rmdirSync(root)
  }
})

test('a finished build\'s last "active" line does not block when Windows reused its PID (11 and 17 Nov)', () => {
  const fixtureName = `build-gate-${randomUUID()}`
  const root = path.join(fixtureProfile(), 'control', 'contracts', fixtureName)
  let lease
  try {
    fs.mkdirSync(root, { recursive: true })
    // The PID belongs to a live process (this one), but that lease began long
    // before this process was created: exactly the stale line from the incident.
    const stale = { schema: 'CODEVALANCHE_PLAYLIST_BUILD_LEASE_V1', pid: process.pid, token: randomUUID(),
      startedAt: new Date(Date.now() - process.uptime() * 1000 - 3600_000).toISOString(), active: true }
    fs.writeFileSync(path.join(root, 'execution.lock'), JSON.stringify(stale) + '\n')
    lease = acquireBuildLease({ fixtureName, settings: null })
    assert.ok(fs.fstatSync(lease.fd).isFile())
  } finally {
    lease?.release()
    if (fs.existsSync(path.join(root, 'execution.lock'))) fs.unlinkSync(path.join(root, 'execution.lock'))
    if (fs.existsSync(root)) fs.rmdirSync(root)
  }
})

test('a build stopped abruptly (its build.lease left behind, owner gone) no longer blocks the next build', () => {
  const fixtureName = `build-gate-${randomUUID()}`
  const root = path.join(fixtureProfile(), 'control', 'contracts', fixtureName)
  let lease
  try {
    fs.mkdirSync(path.join(root, 'build.lease'), { recursive: true })
    const gone = { schema: 'CODEVALANCHE_PLAYLIST_BUILD_LEASE_V1', pid: process.pid, token: randomUUID(),
      startedAt: new Date(Date.now() - process.uptime() * 1000 - 3600_000).toISOString() }
    fs.writeFileSync(path.join(root, 'build.lease', 'owner.json'), JSON.stringify(gone))
    fs.writeFileSync(path.join(root, 'execution.lock'), JSON.stringify({ ...gone, active: true }) + '\n')
    lease = acquireBuildLease({ fixtureName, settings: null })
    assert.ok(fs.fstatSync(lease.fd).isFile())
  } finally {
    lease?.release()
    // Fixture only: the moved-aside lease from this test, then the fixture folder.
    if (fs.existsSync(root)) for (const name of fs.readdirSync(root).filter(n => n.startsWith('build.lease.abandoned-'))) {
      fs.unlinkSync(path.join(root, name, 'owner.json')); fs.rmdirSync(path.join(root, name))
    }
    if (fs.existsSync(path.join(root, 'execution.lock'))) fs.unlinkSync(path.join(root, 'execution.lock'))
    if (fs.existsSync(root)) fs.rmdirSync(root)
  }
})
