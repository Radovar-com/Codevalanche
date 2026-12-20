import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { webRemoteRelayFixture, until, turn } from './_helpers/webRemoteRelayFixture.mjs'
import { WebRemoteClient } from '../web-remote/client.mjs'

// With mocked timers the transport's zero-delay activation timer must be run too.
async function settle(predicate, limit = 5000) {
  for (let i = 0; !predicate(); i++) { if (i >= limit) throw Error('settle_timeout'); mock.timers.tick(0); await turn() }
}
// The real CompanionRoom and the real encrypted transport, in process. The
// browser's sockets can be cut (offline) and made half-open (silent).
async function paired(t) {
  const f = await webRemoteRelayFixture(t)
  const net = { offline: false, silent: null, opened: [] }
  class Socket extends f.Socket {
    constructor(url) {
      super(url); net.opened.push(this)
      if (net.offline) { this.readyState = 3; queueMicrotask(() => this.dispatchEvent(new Event('close'))) }
    }
    send(value) { if (value === 'ping' && this === net.silent) return; return super.send(value) }
  }
  const wakeEvents = new EventTarget()
  const client = new WebRemoteClient({ auth: f.auth, keyStore: f.keyStore, config: f.config, WebSocketImpl: Socket, random: () => 0.5, wakeEvents })
  t.after(() => client.dispose())
  await client.pair((await f.service.openPairing()).code)
  await client.confirmPairing()
  const pending = f.service.snapshot().pending[0]
  await f.service.approve(pending.requestId, pending.code)
  await until(() => client.state.status === 'connected')
  return { f, net, client, wakeEvents, browserSockets: () => net.opened.filter(s => s.readyState === 1 && s.room === net.opened.at(-1).room) }
}

test('offline 30 s, then online: the browser reconnects at once (< 1 s) instead of waiting for its backoff', async t => {
  const p = await paired(t)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  t.after(() => mock.timers.reset())
  p.net.offline = true
  const attemptsBefore = p.net.opened.length
  for (const socket of p.browserSockets()) socket.close()
  await settle(() => p.client.state.status === 'offline')
  // 30 s offline: jittered retries at 1, 3, 7, 15 s all fail; the next waits until 31 s.
  for (let elapsed = 0; elapsed < 30_000; elapsed += 250) { mock.timers.tick(250); for (let i = 0; i < 5; i++) { mock.timers.tick(0); await turn() } }
  assert.equal(p.net.opened.length - attemptsBefore, 4, 'backoff 1+2+4+8 s within 30 s')
  assert.equal(p.client.state.status, 'offline')
  p.net.offline = false
  const fakeStart = Date.now(), wallStart = performance.now()
  p.wakeEvents.dispatchEvent(new Event('online'))
  await settle(() => p.client.state.status === 'connected')
  const fakeMs = Date.now() - fakeStart, wallMs = performance.now() - wallStart
  t.diagnostic(`reconnect after 30 s offline: ${fakeMs} ms timer time, ${wallMs.toFixed(1)} ms wall`)
  assert.ok(fakeMs < 1000, `reconnected within ${fakeMs} ms of coming back online`)
  assert.ok(wallMs < 1000)
  const read = await p.client.request({ method: 'GET', path: '/companion/options' })
  assert.equal(read.status, 200)
})

test('a dropped link retries by itself with backoff, without the user pressing Retry', async t => {
  const p = await paired(t)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  t.after(() => mock.timers.reset())
  for (const socket of p.browserSockets()) socket.close()
  await settle(() => p.client.state.status === 'offline')
  mock.timers.tick(999); for (let i = 0; i < 5; i++) await turn()
  assert.equal(p.client.state.status, 'offline')
  mock.timers.tick(1); await settle(() => p.client.state.status === 'connected')
})

test('wake after long silence on a half-open link swaps to a replacement and keeps serving', async t => {
  const p = await paired(t)
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.after(() => mock.timers.reset())
  mock.timers.tick(15_000) // >= 10 s of silence
  const old = p.net.opened.at(-1)
  p.net.silent = old // half-open: this socket never answers again
  const before = p.net.opened.length
  const states = []; p.client.subscribe(state => states.push(state.status))
  await p.client.wake()
  assert.equal(p.net.opened.length, before + 1, 'one replacement socket')
  assert.equal(old.readyState, 3, 'old half-open socket closed')
  assert.equal(p.client.state.status, 'connected')
  assert.ok(!states.includes('offline'), 'no offline flash while swapping')
  const read = await p.client.request({ method: 'GET', path: '/companion/options' })
  assert.equal(read.status, 200)
})

test('wake on a live recent link only probes it', async t => {
  const p = await paired(t)
  const before = p.net.opened.length
  p.wakeEvents.dispatchEvent(new Event('online'))
  await p.client.wake()
  assert.equal(p.net.opened.length, before)
  assert.equal(p.client.state.status, 'connected')
})
