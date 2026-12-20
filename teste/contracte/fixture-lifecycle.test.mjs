// Exercises the real fixture callback; only external app/PowerShell/capture IO
// is replaced. No executable, authentication, live reset or P1 run is performed.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveRunTestProfile } from '../lib/playlist.mjs'

const repo = path.resolve(import.meta.dirname, '../..')
const runId = `lifecycle-${randomUUID()}`
const root = resolveRunTestProfile()
const stage = path.join(root, 'artifacts', runId)
await fs.mkdir(stage, { recursive: true })
// This contract runs in its own Node process. Even a broken module mock cannot
// fall back to the parent playlist's installed executable or active run ID.
process.env.PLAYLIST_RUN_ID = runId
process.env.PLAYLIST_PROFILE_ROOT = root
process.env.PLAYLIST_STAGE_DIR = stage
process.env.PLAYLIST_REPORT_DIR = path.join(stage, 'contract-report')
process.env.PLAYLIST_EXE = path.join(stage, 'never-created', 'Codevalanche.exe')
let definitions, events, state, active, launches, setupError, stopError, lastInfo, nativeWitnessError
const notify = async (emitter, name, value) => { for (const listener of emitter.listeners(name)) await listener(value) }
function resetScenario() { events = []; state = {}; active = undefined; launches = 0; setupError = undefined; stopError = undefined; nativeWitnessError = undefined }
class App {
  static async launch(testId) {
    events.push('launch'); launches++
    const emitter = new EventEmitter()
    const page = { isClosed: () => false, screenshot: async () => {}, screencast: { start: async () => {}, stop: async () => {} } }
    const app = {
      events: emitter, page, context: { tracing: { start: async () => {}, stop: async () => {} } },
      pid: 1000 + launches, runId, profileRoot: root, exe: 'C:/ContractOnly/Codevalanche.exe', sha256: 'a'.repeat(64), running: true,
      missionScenario: testId === 'T401' ? testId : undefined,
      isRunning: () => app.running,
      lifecycleSnapshot: () => ({ pid: app.pid, mainRunning: app.running, exitCode: app.running ? null : 0,
        signal: null, browserConnected: app.running, pageClosed: !app.running }),
      nativeFailureHints: () => ({ panicDetected: false, panicLocation: null, cannotUnwind: false, runtimeDropInAsync: false }),
      pulse: async () => ({ schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true, profile: path.basename(root), runId, pid: app.pid }),
      beginTest: async () => app.pulse(),
      restart: async () => { events.push('restart'); await notify(emitter, 'beforeRestart'); await notify(emitter, 'page', page) },
      stop: async () => { events.push('stop'); await notify(emitter, 'beforeStop'); if (stopError) throw stopError; app.running = false },
    }
    active = app
    return app
  }
}
mock.module('@playwright/test', { namedExports: { test: { extend(value) { definitions = value; return {} } }, expect: {} } })
mock.module(new URL('../lib/installed-app.ts', import.meta.url).href, { namedExports: { InstalledApp: App } })
mock.module(new URL('../lib/mission-scenario.mjs', import.meta.url).href, { namedExports: {
  stageMissionScenario: async (run, id) => {
    assert.equal(run.runId, runId)
    assert.equal(id, 'T401')
    events.push('stage-mission')
  },
} })
mock.module(new URL('../lib/user-journeys.ts', import.meta.url).href, { namedExports: { seedBaseline: async (_app, setupNativeConnections) => {
  events.push('seed')
  if (setupError) throw setupError
  state.baseline = true
  state.nativeConnections = setupNativeConnections
} } })
mock.module('node:child_process', { namedExports: { execFile: (command, args, options, callback) => {
  events.push('reset')
  assert.equal(path.basename(command).toLowerCase(), 'powershell.exe')
  assert.ok(args.includes(path.join(repo, 'teste', 'reset-case.ps1')))
  assert.equal(options.windowsHide, true)
  assert.equal(options.cwd, repo)
  assert.equal(options.env.PLAYLIST_RUN_ID, runId)
  assert.equal(options.env.PLAYLIST_STAGE_DIR, stage)
  if (active?.running) return callback(new Error('contract app lease still held'))
  state = {}
  callback(null, '', '')
} } })
mock.module(new URL('../lib/report-files.mjs', import.meta.url).href, { namedExports: {
  ensureRunStage: async () => ({ runId, profileRoot: root, stage, report: path.join(stage, 'report'), set: 'P1' }),
  assertPlainPath: async value => value,
  collectApplicationJournal: async () => { events.push('journal'); return { warnings: [], contractOnly: true } },
  collectNativeRunFailureWitness: async input => {
    events.push('native-witness')
    assert.equal(active.running, true, 'native failure state is collected before Stop can change it')
    assert.equal(input.runId, runId)
    assert.equal(input.pid, active.pid)
    assert.equal(input.profileRoot, root)
    if (nativeWitnessError) throw nativeWitnessError
    return { schema: 'CODEVALANCHE_PLAYLIST_NATIVE_FAILURE_V1', events: [], partial: true, truncated: false, warnings: [] }
  },
} })
await import('../fixtures/installed.ts')
const callback = definition => Array.isArray(definition) ? definition[0] : definition
async function infoFor(index, testId = 'T00' + index) {
  const directory = path.join(stage, `case-${index}-${randomUUID()}`)
  await fs.mkdir(directory, { recursive: true })
  const attachments = []
  lastInfo = { file: `${testId}.spec.ts`, status: 'passed', annotations: [], attachments, outputPath: name => path.join(directory, name), attach: async (name, value) => { attachments.push({ name, ...value }) } }
  return lastInfo
}
async function cases(bodies) {
  const execute = async installedApp => { for (let i = 0; i < bodies.length; i++) await callback(definitions.app)(installedApp ? { installedApp } : {}, bodies[i], await infoFor(i + 1)) }
  if (definitions.installedApp) await callback(definitions.installedApp)({}, execute)
  else await execute()
}

test('two cases reset and launch independently; internal restart preserves the current case', async () => {
  resetScenario()
  await cases([
    async app => { events.push('use1'); assert.equal(state.baseline, true); state.fromFirst = true; await app.restart(); assert.equal(state.fromFirst, true)
      assert.equal(app.lifecycleSnapshot().mainRunning, true); assert.equal(app.lifecycleSnapshot().exitCode, null) },
    async () => {
      events.push('use2')
      assert.equal(state.fromFirst, undefined)
      assert.equal(state.baseline, true)
      assert.equal(state.nativeConnections, true)
    },
  ])
  assert.equal(launches, 2)
  assert.equal(events.filter(value => value === 'reset').length, 2)
  assert.ok(events.indexOf('stop') < events.indexOf('journal'))
  assert.ok(events.indexOf('journal') < events.lastIndexOf('reset'))
  assert.equal(active.lifecycleSnapshot().mainRunning, false)
  assert.equal(active.lifecycleSnapshot().exitCode, 0)
})

test('the simulated Mission case preserves the guest fixture without observing any official CLI', async () => {
  resetScenario()
  await callback(definitions.app)({}, async app => {
    assert.equal(app.missionScenario, 'T401')
    assert.equal(state.baseline, true)
    assert.equal(state.nativeConnections, false)
  }, await infoFor(1, 'T401'))
  assert.deepEqual(events.filter(name => name === 'launch' || name === 'seed'), ['launch', 'seed'])
  assert.ok(events.indexOf('reset') < events.indexOf('stage-mission'))
  assert.ok(events.indexOf('stage-mission') < events.indexOf('launch'))
})

test('setup failure still stops the owned app and collects journal before propagating', async () => {
  resetScenario(); setupError = new Error('contract setup failure')
  await assert.rejects(cases([async () => { throw new Error('case body must not run') }]), /contract setup failure/u)
  assert.equal(active.running, false)
  assert.ok(events.indexOf('stop') < events.indexOf('journal'))
})

test('failed cleanup remains a failure and a held app lease prevents the next reset/launch', async () => {
  resetScenario(); stopError = new Error('contract clean exit failure')
  await assert.rejects(cases([async () => { lastInfo.annotations.push({ type: 'observed', description: 'contract prior body success' }) }]), /contract clean exit failure/u)
  assert.ok(events.indexOf('stop') < events.indexOf('journal'))
  assert.match(lastInfo.annotations[0].description, /oprirea curată.*nu a fost confirmată/u)
  assert.doesNotMatch(lastInfo.annotations[0].description, /contract clean exit failure/u)
  await assert.rejects(cases([async () => {}]), /contract app lease still held/u)
  assert.equal(launches, 1)
  assert.equal(active.lifecycleSnapshot().mainRunning, true)
  assert.equal(active.lifecycleSnapshot().exitCode, null)
})


test('body failure attaches native witness by filepath before cleanup and preserves the exact error', async () => {
  resetScenario()
  const original = new Error('contract original body failure')
  await assert.rejects(cases([async () => { throw original }]), error => error === original)
  assert.ok(events.indexOf('native-witness') >= 0)
  assert.ok(events.indexOf('native-witness') < events.indexOf('stop'))
  const attachment = lastInfo.attachments.find(row => row.path?.endsWith('native-run-failure.json'))
  assert.ok(attachment, 'the Romanian reporter needs an actual attachment path')
  assert.equal(JSON.parse(await fs.readFile(attachment.path, 'utf8')).schema, 'CODEVALANCHE_PLAYLIST_NATIVE_FAILURE_V1')
})

test('native witness failure stays a warning and cannot replace the original test error', async () => {
  resetScenario()
  nativeWitnessError = new Error('private fixture diagnostic detail')
  const original = new Error('contract original failure survives diagnostic')
  await assert.rejects(cases([async () => { throw original }]), error => error === original)
  assert.ok(events.includes('native-witness'))
  assert.equal(active.running, false)
  const evidence = lastInfo.attachments.find(row => row.name === 'evidence-status')
  const warnings = JSON.parse(evidence.body.toString()).warnings
  assert.ok(warnings.length > 0)
  assert.doesNotMatch(JSON.stringify(warnings), /private fixture/u)
})
