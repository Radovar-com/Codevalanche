import assert from 'node:assert/strict'
import test from 'node:test'
import { InstalledApp } from '../lib/installed-app.ts'

function fixture(populated = false) {
  const app = new InstalledApp('C:\\test\\Codevalanche.exe', 'C:\\test\\creator-desktop-test', 'private-fixture', 'a'.repeat(64))
  app.child = { pid: 123, exitCode: null, signalCode: null }
  app.page = { evaluate: async () => populated }
  const events = []
  app.events.on('beforePrivateInput', () => events.push('pause'))
  app.events.on('afterPrivateInput', () => events.push('resume'))
  app.stop = async () => { events.push('close'); app.child.exitCode = 0 }
  return { app, events }
}
test('recording pauses before private work and resumes only after cleared input', async () => {
  const { app, events } = fixture()
  const result = await app.withPrivateInput(async () => { assert.equal(app.privateInputActive, true); events.push('private'); return { saved: true } })
  assert.deepEqual(result, { saved: true })
  assert.deepEqual(events, ['pause', 'private', 'resume'])
  assert.equal(app.privateInputActive, false)
})
test('a private failure closes the owned page and never exposes the original error', async () => {
  const { app, events } = fixture()
  await assert.rejects(app.withPrivateInput(async () => { throw Error('FAKE_PRIVATE_TEST_VALUE') }), error => {
    assert.doesNotMatch(error.message, /FAKE_PRIVATE_TEST_VALUE/)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.deepEqual(events, ['pause', 'close'])
  assert.equal(app.isRunning(), false)
})
test('remaining password data prevents recording from resuming', async () => {
  const { app, events } = fixture(true)
  await assert.rejects(app.withPrivateInput(async () => undefined), /datele dedicate/)
  assert.deepEqual(events, ['pause', 'close'])
})

test('a closed page does not manufacture an exited main process in lifecycle evidence', () => {
  const { app } = fixture()
  app.browser = { isConnected: () => false }
  app.page = { isClosed: () => true }
  assert.deepEqual(app.lifecycleSnapshot(), { pid: 123, mainRunning: true, exitCode: null, signal: null, browserConnected: false, pageClosed: true })
})

test('native termination evidence preserves the actual exit code', () => {
  const { app } = fixture()
  app.child.exitCode = 101
  app.browser = { isConnected: () => false }
  app.page = { isClosed: () => true }
  assert.equal(app.lifecycleSnapshot().mainRunning, false)
  assert.equal(app.lifecycleSnapshot().exitCode, 101)
})

test('fatal hints expose source locations, never raw process output', () => {
  const { app } = fixture()
  app.nativeStderrTail = "private-field=FAKE_PRIVATE_VALUE\nthread 'main' panicked at src/native.rs:42:7:\nprivate-field=FAKE_PRIVATE_VALUE"
  const hints = app.nativeFailureHints()
  assert.equal(hints.panicDetected, true)
  assert.equal(hints.panicLocation, 'src/native.rs:42:7')
  assert.doesNotMatch(JSON.stringify(hints), /FAKE_PRIVATE_VALUE/)
})
