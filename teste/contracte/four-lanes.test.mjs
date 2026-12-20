import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import path from 'node:path'
import { isSimulatedMission, parsePlaylist, resolveTestProfile, selectPlaylistRows } from '../lib/playlist.mjs'
import { playlistLane, planPlaylistLanes, runPlaylistLanes, mergeLaneResults, hasLaneExecutableEvidence, needsBaselineCli, missionScenarioForTest, chaosScenarioForTest } from '../lib/lanes.mjs'
import { createHash } from 'node:crypto'
import { assertLaneExecutableHash, laneInstallRoot } from '../lib/report-preflight.mjs'
import { runEnvironment } from '../lib/report-files.mjs'
import { assertOwnedPulse } from '../lib/installed-guard.mjs'

const rows = parsePlaylist(await readFile(new URL('../PLAYLIST.md', import.meta.url), 'utf8'))
const appData = 'C:\\Users\\Fixture\\AppData\\Roaming'

test('four lanes own distinct profiles, projects, ports and locks', () => {
  const identities = [1, 2, 3, 4].map(number => {
    const lane = playlistLane(String(number))
    const root = resolveTestProfile(appData, lane.number)
    assert.equal(root, path.win32.join(appData, 'creator-desktop-test-' + number))
    return { root, projects: path.win32.join(root, 'live/projects'), port: lane.cdpPort,
      appLock: path.win32.join(root, 'control/app.lock'), executionLock: path.win32.join(root, 'control/execution.lock') }
  })
  for (const key of Object.keys(identities[0])) assert.equal(new Set(identities.map(lane => lane[key])).size, 4)
  for (const bad of ['0', '5', '01', '../profile']) assert.throws(() => playlistLane(bad))
  assert.throws(() => resolveTestProfile(identities[0].root, 2))
  assert.equal(resolveTestProfile(appData), path.win32.join(appData, 'creator-desktop-test'))
  const env = { APPDATA: appData, PLAYLIST_RUN_ID: 'synthetic', PLAYLIST_LANE: '2', PLAYLIST_LANE_PARTITION: '1' }
  assert.equal(runEnvironment(env).profileRoot, identities[1].root)
  assert.throws(() => runEnvironment({ ...env, PLAYLIST_PROFILE_ROOT: identities[0].root }))
  assert.throws(() => runEnvironment({ ...env, PLAYLIST_STAGE_DIR: identities[0].projects }))
  const identity = { pid: 123, runId: 'synthetic', profile: 'creator-desktop-test-1' }
  const pulse = { ...identity, schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true }
  assertOwnedPulse(pulse, identity)
  assert.throws(() => assertOwnedPulse({ ...pulse, profile: 'creator-desktop-test-2' }, identity))
})

test('P1 and Tot preserve the serial selection exactly once', () => {
  for (const set of ['P1', 'Tot']) {
    const plan = planPlaylistLanes(rows, set)
    assert.ok(plan.every(lane => lane.rows.length > 0))
    assert.ok(plan[0].rows.some(row => row.id === 'T011'))
    assert.ok(plan.slice(0, 2).some(lane => lane.rows.some(row => row.id === 'T001')))
    const actual = plan.flatMap(lane => lane.rows.map(row => row.id)).sort()
    const expected = rows.filter(row => !/^T80[1-3]$/u.test(row.id) && (set === 'Tot' ? !isSimulatedMission(row.id) : row.priority === 'P1')).map(row => row.id).sort()
    assert.deepEqual(actual, expected)
    const reports = plan.map(lane => ({ tests: lane.rows.map(row => ({ id: row.id, status: 'passed', evidence: [] })) }))
    assert.deepEqual(mergeLaneResults(plan, reports).map(row => row.id).sort(), expected)
    assert.equal(mergeLaneResults(plan, [null, ...reports.slice(1)]).length, expected.length - plan[0].rows.length)
    const wrong = reports.map(report => ({ tests: [...report.tests] }))
    wrong[0].tests.push(wrong[1].tests[0])
    assert.throws(() => mergeLaneResults(plan, wrong))
  }
  assert.throws(() => planPlaylistLanes([...rows, rows[0]], 'Tot'))
})

test('an old or changed binary cannot launch a lane', () => {
  const exe = 'C:\\Fixture\\creator-desktop-test\\installed\\Codevalanche.exe'
  const old = Buffer.from('CODEVALANCHE_PLAYLIST_TEST_MODE_V1')
  const current = Buffer.concat([old, Buffer.from('CODEVALANCHE_PLAYLIST_FOUR_LANES_V1')])
  assert.throws(() => laneInstallRoot(exe, old, 'lane-root', 1), /suport/u)
  assert.equal(laneInstallRoot(exe, old, 'serial-root'), 'serial-root')
  assert.equal(laneInstallRoot(exe, current, 'lane-root', 1), path.win32.dirname(path.win32.dirname(exe)))
  const hash = createHash('sha256').update(current).digest('hex')
  assertLaneExecutableHash(current, hash)
  assert.throws(() => assertLaneExecutableHash(old, hash), /schimbat/u)
})

test('four lanes can run at once with real agents confined to two lanes', async () => {
  const future = { id: 'T999', priority: 'P1' }
  const plan = planPlaylistLanes([...rows, future], 'Tot')
  const realCodes = ['T004', 'T005', 'T012', 'T013', 'T061', 'T062', 'T102', 'T103', 'T203', 'T227', 'T999']
  let active = 0, activeReal = 0, peak = 0, peakReal = 0
  const results = await runPlaylistLanes(plan, async lane => {
    const real = lane.rows.some(row => realCodes.includes(row.id))
    if (real) assert.ok(lane.number <= 2)
    active++; activeReal += Number(real)
    peak = Math.max(peak, active); peakReal = Math.max(peakReal, activeReal)
    await new Promise(resolve => setImmediate(resolve))
    active--; activeReal -= Number(real)
    return lane.number
  })
  assert.deepEqual(results, [1, 2, 3, 4])
  assert.equal(peak, 4)
  assert.equal(peakReal, 2)
})

test('fresh lane profiles require CLI authentication only outside known UI-only baseline cases', () => {
  for (const id of ['T003', 'T011', 'T014', 'T015', 'T182']) {
    assert.equal(needsBaselineCli(id, '3'), false, id)
    assert.equal(needsBaselineCli(id, undefined), true, id)
  }
  for (const id of ['T001', 'T004', 'T005', 'T012', 'T013', 'T999']) {
    assert.equal(needsBaselineCli(id, '1'), true, id)
  }
})

test('fake Missions cases require their own lanes and attested scenario', () => {
  for (const code of ['T401', 'T420']) {
    assert.equal(missionScenarioForTest(code, '3'), code)
    assert.equal(missionScenarioForTest(code, '4'), code)
    for (const lane of [undefined, '1', '2', '5']) assert.throws(() => missionScenarioForTest(code, lane))
  }
  for (const code of ['T001', 'T400', 'T421']) assert.equal(missionScenarioForTest(code, '3'), undefined)
  const identity = { pid: 123, runId: 'synthetic', profile: 'creator-desktop-test-3', missionScenario: 'T401' }
  const pulse = { ...identity, schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true,
    missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' }
  assertOwnedPulse(pulse, identity)
  assert.throws(() => assertOwnedPulse({ ...pulse, missionScenario: 'T402' }, identity))
  assert.throws(() => assertOwnedPulse({ ...pulse, missionCliIdentity: undefined }, identity))
  assert.throws(() => assertOwnedPulse(pulse, { ...identity, missionScenario: undefined }))
})

test('the Missions set selects only T401–T420 and stays outside the real-agent lanes', () => {
  const missionRows = Array.from({ length: 20 }, (_, index) => ({
    id: 'T' + (401 + index), priority: 'P2', action: 'Simulated case', expected: 'Owned fixture',
  }))
  const futureRealCase = { id: 'T421', priority: 'P2' }
  const allRows = [...rows.filter(row => !isSimulatedMission(row.id) && row.id !== futureRealCase.id), ...missionRows, futureRealCase]
  const plan = planPlaylistLanes(allRows, 'Misiuni')
  assert.deepEqual(plan.slice(0, 2).map(lane => lane.rows.length), [0, 0])
  assert.deepEqual(plan.slice(2).map(lane => lane.rows.length), [10, 10])
  assert.deepEqual(plan.flatMap(lane => lane.rows.map(row => row.id)).sort(), missionRows.map(row => row.id))
  const night = planPlaylistLanes(allRows, 'Tot')
  assert.ok(night.slice(0, 2).some(lane => lane.rows.some(row => row.id === 'T421')))
  assert.ok(night.flatMap(lane => lane.rows).every(row => !isSimulatedMission(row.id)))
  assert.ok(selectPlaylistRows(allRows, 'Tot').every(row => !isSimulatedMission(row.id)))
})

test('only PowerShell host probes can pass without an app launch receipt', () => {
  const sha = 'candidate'
  const toolsOnly = { tests: [{ id: 'T036', status: 'passed' }, { id: 'T303', status: 'passed' }] }
  assert.equal(hasLaneExecutableEvidence(toolsOnly, sha), true)
  const appCase = { tests: [...toolsOnly.tests, { id: 'T001', status: 'passed' }] }
  assert.equal(hasLaneExecutableEvidence(appCase, sha), false)
  assert.equal(hasLaneExecutableEvidence({ ...appCase, tools: { installedApp: { sha256: sha } } }, sha), true)
  assert.equal(hasLaneExecutableEvidence({ ...toolsOnly, tools: { installedApp: { sha256: 'other' } } }, sha), false)
})

test('Calitate-Haos selects only the three admitted scenarios on QA lanes 3 and 4', () => {
  const ids = ['T801', 'T802', 'T803']
  const baseline = rows.filter(row => !ids.includes(row.id))
  const cases = [...baseline, ...ids.map(id => ({ id, priority: 'P1' }))]
  const plan = planPlaylistLanes(cases, 'Calitate-Haos')
  assert.deepEqual(plan.map(lane => lane.rows.length), [0, 0, 2, 1])
  assert.deepEqual(plan.flatMap(lane => lane.rows.map(row => row.id)).sort(), ids)
  for (const set of ['P1', 'Tot', 'Misiuni']) {
    assert.ok(selectPlaylistRows(cases, set).every(row => !ids.includes(row.id)))
  }
  for (const id of ids) {
    for (const lane of ['3', '4']) assert.equal(chaosScenarioForTest(id, lane, 'Calitate-Haos'), id)
    for (const lane of [undefined, '1', '2']) assert.throws(() => chaosScenarioForTest(id, lane, 'Calitate-Haos'))
    assert.throws(() => chaosScenarioForTest(id, '3', 'Tot'))
  }
  const identity = { pid: 123, runId: 'synthetic', profile: 'creator-desktop-test-3', chaosScenario: 'T802' }
  const pulse = { ...identity, schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true,
    missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' }
  assertOwnedPulse(pulse, identity)
  assert.throws(() => assertOwnedPulse({ ...pulse, chaosScenario: 'T801' }, identity))
  assert.throws(() => assertOwnedPulse({ ...pulse, missionScenario: 'T401' }, identity))
})
