import assert from 'node:assert/strict'
import test from 'node:test'
import { createCodevalancheDesktopComputerUseRuntime } from '../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts'
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version } from '../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts'

let serial = 0
function fixture(stopMode: 'ack' | 'error' | 'throw' | 'wrong_id' = 'ack') {
  const runId = `sol17-${++serial}`
  const calls: any[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const session = { id: `session-${runId}`, runId, turnId: 'turn', startedAtMs: 1,
    target: { id: 'window', appId: 'app', title: 'Fixture', bounds: { x: 0, y: 0, width: 20, height: 20 }, scaleFactor: 1, controlTier: 'full' } }
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, log() {}, readSettingsEnabled: async () => true,
    host: { async request(envelope) {
      calls.push(envelope)
      const reply = (response: any) => ({ protocolVersion: version, requestId: envelope.requestId, response })
      if (envelope.request.type === 'begin_session') { entered.resolve(); await release.promise; return reply({ type: 'session_started', session }) }
      if (envelope.request.type === 'stop_session') {
        if (stopMode === 'throw') throw new Error('sol17_stop_unconfirmed')
        if (stopMode === 'error') return reply({ type: 'error', error: { code: 'unavailable', message: 'sol17_stop_unconfirmed', retryable: false } })
        return reply({ type: 'session_stopped', sessionId: stopMode === 'wrong_id' ? 'another-session' : session.id, reason: 'owner_exited' })
      }
      throw new Error('Unexpected fixture verb')
    }, async stop() {} } })
  runtime.bindRunWorkspace(runId, `workspace-${runId}`)
  const begin = () => runtime.host.request({ protocolVersion: version, requestId: `request-${runId}`, runId, turnId: 'turn', request: { type: 'begin_session', appId: 'app', windowId: 'window', grantId: 'grant' } })
  return { runtime, begin, entered, release, calls, session }
}

for (const stopMode of ['ack', 'error', 'throw', 'wrong_id'] as const) {
  test(`late begin cleanup: ${stopMode}`, async () => {
    const f = fixture(stopMode)
    const pending = f.begin()
    await f.entered.promise
    const stop = await f.runtime.stopActiveSession()
    assert.equal(stop.ok, false, 'pending native begin cannot already confirm Stop')
    f.release.resolve()
    assert.equal((await pending).response.type, 'error', 'retired session never published to owner')
    const authority = f.runtime.readSnapshot().authority
    console.log(JSON.stringify({ probe: 'late-cleanup', stopMode, authority, stopCalls: f.calls.filter(c => c.request.type === 'stop_session').map(c => c.request.sessionId) }))
    assert.deepEqual(f.calls.filter(c => c.request.type === 'stop_session').map(c => c.request.sessionId), [f.session.id])
    assert.equal(authority.appliedState, stopMode === 'ack' ? 'stopped' : 'unknown')
    if (stopMode !== 'ack') assert.ok(authority.stopError)
  })
}

test('authority does not claim stopped while begin is dispatched and unresolved', async () => {
  const f = fixture()
  const snapshots: any[] = []
  const unsub = f.runtime.subscribeAuthority(snapshot => snapshots.push(snapshot))
  const pending = f.begin()
  await f.entered.promise
  const authority = f.runtime.readSnapshot().authority
  const lastNotified = snapshots.at(-1)
  console.log(JSON.stringify({ probe: 'in-flight-begin', authority, lastNotified: snapshots.at(-1) }))
  // Release the healthy fixture before checking the contract.
  f.release.resolve()
  await pending
  await f.runtime.stopActiveSession()
  unsub()
  assert.equal(authority.inFlightEffects, 1)
  assert.equal(authority.appliedState, 'starting')
  assert.deepEqual(authority, lastNotified, 'one sequence identifies one canonical projection')
})

test('authority callback sequences remain monotonic when another subscriber writes a preference', async () => {
  const f = fixture()
  const seqs: number[] = []
  let reenter = false
  f.runtime.subscribeAuthority(() => {
    if (reenter) { reenter = false; void f.runtime.applySettingsEnabled(true) }
  })
  f.runtime.subscribeAuthority(snapshot => seqs.push(snapshot.seq))
  reenter = true
  await f.runtime.applySettingsEnabled(true)
  console.log(JSON.stringify({ probe: 'reentrant-subscribe', seqs }))
  assert.ok(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1]!))
})

test('subscribe afterSeq applies to future deliveries too', async () => {
  const f = fixture()
  const afterSeq = f.runtime.readSnapshot().authority.seq + 2
  const seqs: number[] = []
  f.runtime.subscribeAuthority(snapshot => seqs.push(snapshot.seq), afterSeq)
  await f.runtime.applySettingsEnabled(true)
  console.log(JSON.stringify({ probe: 'future-cursor', afterSeq, seqs }))
  assert.ok(seqs.every(seq => seq > afterSeq))
})

test('a begin timeout keeps unknown native outcome instead of confirming a later Stop', async () => {
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, log() {}, readSettingsEnabled: async () => true,
    host: { async request() { throw new Error('computer_use_host_request_timed_out') }, async stop() {} } })
  runtime.bindRunWorkspace('sol17-timeout', 'workspace-timeout')
  const response = await runtime.host.request({ protocolVersion: version, requestId: 'timeout', runId: 'sol17-timeout', turnId: 'turn', request: { type: 'begin_session', appId: 'app', windowId: 'window', grantId: 'grant' } })
  assert.equal(response.response.type, 'error')
  if (response.response.type === 'error') assert.match(response.response.error.message, /outcome is unknown/)
  const beforeStop = runtime.readSnapshot().authority
  const stop = await runtime.stopActiveSession()
  console.log(JSON.stringify({ probe: 'begin-timeout', beforeStop, stop, afterStop: runtime.readSnapshot().authority }))
  assert.equal(stop.ok, false)
  assert.equal(runtime.readSnapshot().authority.appliedState, 'unknown')
})

test('passive callbacks, real afterSeq cursor, unsubscribe and throwing listener remain healthy', async () => {
  const f = fixture()
  const before = f.runtime.readSnapshot().authority.seq
  const seqs: number[] = []
  f.runtime.subscribeAuthority(() => { throw new Error('projection unavailable') })
  const unsubscribe = f.runtime.subscribeAuthority(snapshot => seqs.push(snapshot.seq), before)
  assert.deepEqual(seqs, [])
  await f.runtime.applySettingsEnabled(true)
  assert.deepEqual(seqs, [before + 1])
  unsubscribe()
  await f.runtime.applySettingsEnabled(true)
  assert.deepEqual(seqs, [before + 1])
})
