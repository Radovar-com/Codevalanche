import assert from 'node:assert/strict'
import test from 'node:test'
import { createCodevalancheDesktopComputerUseRuntime } from '../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts'
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version } from '../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts'

let serial = 0
function fixture() {
  const runId = `sol17-fix2-${++serial}`
  const workspaceId = `workspace-${runId}`
  const calls: any[] = []
  const stopEntered = Promise.withResolvers<void>()
  const stopRelease = Promise.withResolvers<void>()
  const beginEntered = Promise.withResolvers<void>()
  const beginRelease = Promise.withResolvers<void>()
  let holdStop = false
  let holdBegin = false
  let wrongStopId = false
  const session = { id: `session-${runId}`, runId, turnId: 'turn', startedAtMs: 1,
    target: { id: 'window', appId: 'app', title: 'Fixture', bounds: { x: 0, y: 0, width: 20, height: 20 }, scaleFactor: 1, controlTier: 'full' } }
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, log() {}, readSettingsEnabled: async () => true,
    host: { async request(envelope) {
      calls.push(envelope)
      const reply = (response: any) => ({ protocolVersion: version, requestId: envelope.requestId, response })
      if (envelope.request.type === 'begin_session') {
        beginEntered.resolve()
        if (holdBegin) await beginRelease.promise
        return reply({ type: 'session_started', session })
      }
      if (envelope.request.type === 'stop_session') {
        if (holdStop) { holdStop = false; stopEntered.resolve(); await stopRelease.promise }
        return reply({ type: 'session_stopped', sessionId: wrongStopId ? 'wrong-session' : String(envelope.request.sessionId), reason: 'owner_exited' })
      }
      if (envelope.request.type === 'launch_app') return reply({ type: 'apps', apps: [] })
      throw new Error('Unexpected fixture verb')
    }, async stop() {} } })
  runtime.bindRunWorkspace(runId, workspaceId)
  const request = (type = 'begin_session') => runtime.host.request({ protocolVersion: version, requestId: `request-${++serial}`, runId, turnId: 'turn', request: { type, appId: 'app', windowId: 'window', grantId: 'grant' } })
  return { runtime, runId, workspaceId, calls, request, stopEntered, stopRelease, beginEntered, beginRelease,
    holdStop() { holdStop = true }, holdBegin() { holdBegin = true }, wrongStop() { wrongStopId = true } }
}

for (const stopNewGeneration of [false, true]) {
  test(`old endRun cleanup preserves explicitly rebound generation; new Stop=${stopNewGeneration}`, async () => {
    const f = fixture()
    assert.equal((await f.request()).response.type, 'session_started')
    f.holdStop()
    const ending = f.runtime.endRun(f.runId)
    await f.stopEntered.promise
    f.runtime.bindRunWorkspace(f.runId, f.workspaceId)
    if (stopNewGeneration) await f.runtime.stopActiveSession()
    f.stopRelease.resolve()
    await ending
    const callsBefore = f.calls.length
    const response = await f.request('launch_app')
    assert.equal(response.response.type, stopNewGeneration ? 'error' : 'apps')
    assert.equal(f.calls.length - callsBefore, stopNewGeneration ? 0 : 1)
  })
}

test('reentrant registration survives complete old endRun withdrawal', async () => {
  const f = fixture()
  let rebind = false
  const unsubscribe = f.runtime.subscribeAuthority(() => {
    if (rebind) { rebind = false; f.runtime.bindRunWorkspace(f.runId, 'new-workspace') }
  })
  rebind = true
  await f.runtime.endRun(f.runId)
  unsubscribe()
  assert.equal((await f.request('launch_app')).response.type, 'apps')
})

test('Stop in starting callback fences dispatch and leaves stopped-run barrier', async () => {
  const f = fixture()
  let stopping: Promise<unknown> | undefined
  const unsubscribe = f.runtime.subscribeAuthority(snapshot => {
    if (snapshot.appliedState === 'starting' && !stopping) stopping = f.runtime.stopActiveSession()
  })
  assert.equal((await f.request()).response.type, 'error')
  await stopping
  unsubscribe()
  assert.equal(f.calls.length, 0, 'reentrant withdrawal is checked before native host call')
  assert.equal((await f.request('launch_app')).response.type, 'error')
  assert.equal(f.calls.length, 0)
})

test('late cleanup ACK for another session retains unknown', async () => {
  const f = fixture()
  f.holdBegin()
  const pending = f.request()
  await f.beginEntered.promise
  await f.runtime.stopActiveSession()
  f.wrongStop()
  f.beginRelease.resolve()
  assert.equal((await pending).response.type, 'error')
  const snapshot = f.runtime.readSnapshot()
  assert.equal(snapshot.activeSession, null)
  assert.equal(snapshot.authority.appliedState, 'unknown')
  assert.equal(snapshot.authority.stopError, 'computer_use_late_session_stop_unconfirmed')
})

for (const wrongId of [false, true]) {
  test(`late cleanup only publishes terminal receipt for its exact session; wrongId=${wrongId}`, async () => {
    const f = fixture()
    f.holdBegin()
    const pending = f.request()
    await f.beginEntered.promise
    await f.runtime.stopActiveSession()
    const states: string[] = []
    const unsubscribe = f.runtime.subscribeAuthority(snapshot => states.push(snapshot.appliedState))
    if (wrongId) f.wrongStop()
    f.beginRelease.resolve()
    await pending
    unsubscribe()
    console.log(JSON.stringify({ probe: 'cleanup-receipt-notifications', wrongId, states }))
    assert.equal(states.includes('stopped'), !wrongId, 'an invalid receipt must not publish a confirmed terminal transition even transiently')
  })
}
