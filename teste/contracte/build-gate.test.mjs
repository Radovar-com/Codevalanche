import test from 'node:test'
import assert from 'node:assert/strict'
import { createCandidateBinding, assessPlaylistAcceptance, resolvePlaylistBuildDistDirectory } from '../../scripts/codevalanche-playlist-build-gate.mjs'

const hash = digit => digit.repeat(64)
const sourceCommit = 'a'.repeat(40)
test('playlist build output stays in the fixed test profile and ignores arbitrary output paths', () => {
  assert.equal(resolvePlaylistBuildDistDirectory({ repoRoot: 'C:\\repo', env: {} }), 'C:\\repo\\dist-tauri')
  assert.equal(resolvePlaylistBuildDistDirectory({ repoRoot: 'C:\\repo', env: { USERPROFILE: 'C:\\Users\\fixture', APPDATA: 'C:\\Users\\fixture\\AppData\\Roaming', CODEVALANCHE_PLAYLIST_BUILD: '1', CODEVALANCHE_DESKTOP_DIST_DIR: 'D:\\unrelated' }, settings: null }), 'C:\\Users\\fixture\\AppData\\Roaming\\creator-desktop-test\\build\\dist')
  assert.throws(() => resolvePlaylistBuildDistDirectory({ repoRoot: 'C:\\repo', env: { CODEVALANCHE_PLAYLIST_BUILD: '1', APPDATA: 'C:\\fixture\\creator-desktop' } }))
})
function fixture() {
  const inventory = { schemaVersion: 2, sourceCommit, buildReceipt: { identitySha256: hash('b') },
    installer: { fileName: 'Codevalanche-Desktop-Setup-test.exe', size: 100, sha256: hash('c') },
    nativePayload: { byteClasses: {
      pre_bundle: { sourceCommit, buildReceiptIdentity: hash('b'), files: [{ path: 'Codevalanche.exe', size: 50, sha256: hash('d') }] },
      post_bundle: { sourceCommit, buildReceiptIdentity: hash('b'), files: [{ path: 'Codevalanche.exe', size: 50, sha256: hash('e') }] },
    } } }
  const buildReceipt = { schema: 'codevalanche.desktop.tauri-build-receipt@1', commit: sourceCommit,
    version: '1.2.3', releaseBindable: true, rehearsal: false,
    sourceIdentity: { git: { commit: sourceCommit, dirty: false }, releaseBindable: true },
    installer: { fileName: inventory.installer.fileName, sizeBytes: 100 } }
  const candidate = createCandidateBinding({ inventory, buildReceipt, inventorySha256: hash('f'), installerSha256: hash('c'), installerSize: 100 })
  const installed = { exe: 'C:\\Users\\fixture\\AppData\\Local\\Programs\\Codevalanche\\Codevalanche.exe', sha256: hash('e') }
  const report = { schema: 'CODEVALANCHE_PLAYLIST_REPORT_V1', set: 'P1', runId: 'run-fixture',
    startedAt: '2026-11-05T12:01:00.000Z', finishedAt: '2026-11-05T12:02:00.000Z', runnerStatus: 'finished',
    total: 15, passed: 15, failed: 0, awaitingData: 0, skipped: 0, missing: 0, invalid: false, complete: true, exitCode: 0,
    tests: Array.from({ length: 15 }, (_, i) => ({ id: `T${String(i + 1).padStart(3, '0')}`, priority: 'P1', status: 'passed' })),
    tools: { installedApp: { ...installed, pid: 4321, runId: 'run-fixture', observed: true } } }
  const installation = { schema: 'CODEVALANCHE_PLAYLIST_INSTALLATION_V1', candidateId: candidate.id,
    installerSha256: hash('c'), sourceCommit, exe: installed.exe, exeSha256: installed.sha256, exitCode: 0,
    startedAt: '2026-11-05T12:00:00.000Z', finishedAt: '2026-11-05T12:00:30.000Z' }
  return { inventory, buildReceipt, candidate, installed, report, installation,
    installedRoots: ['C:\\Users\\fixture\\AppData\\Local\\Programs'], now: Date.parse('2026-11-05T12:03:00.000Z') }
}

test('a normal build creates a candidate, never an installed/P1 accepted version', () => {
  const { candidate } = fixture()
  assert.equal(candidate.status, 'candidate')
  assert.equal(candidate.installed, false)
  assert.deepEqual(candidate.acceptance, { accepted: false, complete: false, status: 'pending', reason: 'P1_NOT_RUN_ON_INSTALLED_EXE', exitCode: 1 })
  assert.equal(candidate.binding.exeSha256, hash('e'))
})

test('all P1 passed on the observed installed post_bundle bytes accepts this candidate', () => {
  const result = assessPlaylistAcceptance(fixture())
  assert.equal(result.accepted, true)
  assert.equal(result.complete, true)
  assert.equal(result.exitCode, 0)
})

test('missing report stays pending and cannot be delivered', () => {
  const f = fixture(); f.report = null
  assert.equal(assessPlaylistAcceptance(f).accepted, false)
  assert.equal(assessPlaylistAcceptance(f).exitCode, 1)
})

test('T002 and T011 awaiting data are neither success nor failed P1', () => {
  for (const id of ['T002', 'T011']) {
    const f = fixture(); f.report.tests.find(row => row.id === id).status = 'awaiting-data'
    f.report.complete = false; f.report.passed = 14; f.report.awaitingData = 1; f.report.exitCode = 1
    const result = assessPlaylistAcceptance(f)
    assert.equal(result.status, 'awaiting-data')
    assert.equal(result.accepted, false); assert.equal(result.complete, false); assert.equal(result.exitCode, 1)
  }
})

test('summary flags cannot hide failed, missing, duplicate or non-P1 tests', () => {
  for (const mutate of [
    f => { f.report.tests[0].status = 'failed' },
    f => { f.report.tests.pop() },
    f => { f.report.tests[1].id = 'T001' },
    f => { f.report.tests[0].priority = 'P2' },
    f => { f.report.tests[0].id = 'T016' },
    f => { f.report.runnerStatus = 'interrupted' },
    f => { f.report.complete = false },
  ]) { const f = fixture(); mutate(f); assert.equal(assessPlaylistAcceptance(f).accepted, false) }
})

test('a filename or an unobserved hash does not prove an installed run', () => {
  for (const mutate of [
    f => { delete f.report.tools.installedApp },
    f => { f.report.tools.installedApp.observed = false },
    f => { f.report.tools.installedApp.sha256 = hash('d') },
    f => { f.installed.sha256 = hash('d') },
    f => { f.report.tools.installedApp.runId = 'another-run' },
    f => { f.report.tools.installedApp.pid = 0 },
    f => { f.installed.exe = f.report.tools.installedApp.exe = 'C:\\repo\\target\\Codevalanche.exe' },
  ]) { const f = fixture(); mutate(f); assert.equal(assessPlaylistAcceptance(f).accepted, false) }
})

test('installer/source binding and post-install ordering refuse stale P1 proof', () => {
  for (const mutate of [
    f => { f.installation.candidateId = hash('1') },
    f => { f.installation.installerSha256 = hash('2') },
    f => { f.installation.sourceCommit = '3'.repeat(40) },
    f => { f.installation.finishedAt = '2026-11-05T12:01:30.000Z' },
    f => { f.installation.exitCode = 1 },
  ]) { const f = fixture(); mutate(f); assert.equal(assessPlaylistAcceptance(f).accepted, false) }
})

test('candidate creation rejects pre_bundle substitution and mismatched supply-chain identities', () => {
  for (const mutate of [
    f => { f.inventory.nativePayload.byteClasses.post_bundle.sourceCommit = '1'.repeat(40) },
    f => { f.inventory.nativePayload.byteClasses.post_bundle.buildReceiptIdentity = hash('1') },
    f => { delete f.inventory.nativePayload.byteClasses.post_bundle },
    f => { f.inventory.installer.sha256 = hash('1') },
    f => { f.buildReceipt.commit = '1'.repeat(40) },
    f => { f.buildReceipt.sourceIdentity.git.dirty = true },
    f => { f.buildReceipt.rehearsal = true },
  ]) {
    const f = fixture(); mutate(f)
    assert.throws(() => createCandidateBinding({ ...f, inventorySha256: hash('f'), installerSha256: hash('c'), installerSize: 100 }))
  }
})
