import assert from 'node:assert/strict'
import test from 'node:test'
let createFlight
try { ({ createCodevalancheStudioBootstrapFlight: createFlight } = await import('../../app/studio/_components/boot/codevalancheStudioBootstrapFlight.ts')) } catch { /* Expected RED until the isolated flight exists. */ }
const input = (overrides = {}) => ({ searchParams: new URLSearchParams('workspaceId=kept&conversationId=saved'), subject: { tenantId: 'a', userId: 'user' }, sessionGeneration: 2, parallelReads: true, ...overrides })
const ready = { kind: 'ready', props: { selected: { selectedConversationId: 'saved' } } }
function fixture() {
  assert.equal(typeof createFlight, 'function', 'a bootstrap flight must hand the prepared selection to the same verified identity')
  const pending = []
  const flight = createFlight({ load: options => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    pending.push({ options, resolve, reject })
  }) })
  return { flight, pending }
}

test('prepared selection survives preference completion and is handed over exactly once', async () => {
  const { flight, pending } = fixture()
  flight.prime(input())
  assert.equal(pending.length, 1)
  pending[0].resolve(ready)
  const result = await flight.load(input())
  assert.equal(result, ready)
  const next = flight.load(input())
  assert.equal(pending.length, 2, 'a refresh must not reuse consumed data')
  pending[1].resolve({ kind: 'redirect', href: '/studio' })
  assert.deepEqual(await next, { kind: 'redirect', href: '/studio' })
})

test('account generation and route changes cannot consume a previous selection', async () => {
  for (const overrides of [{ sessionGeneration: 3 }, { subject: { tenantId: 'b', userId: 'user' } }, { subject: { tenantId: 'a', userId: 'other' } }, { searchParams: new URLSearchParams('workspaceId=other') }]) {
    const { flight, pending } = fixture()
    flight.prime(input())
    const next = flight.load(input(overrides))
    assert.equal(pending[0].options.signal.aborted, true)
    pending[1].resolve({ kind: 'not-found' })
    assert.deepEqual(await next, { kind: 'not-found' })
  }
})

test('authorization loss cancels prepared and already consumed in-flight IO', async () => {
  const { flight, pending } = fixture()
  flight.prime(input())
  const result = flight.load(input())
  flight.cancel()
  assert.equal(pending[0].options.signal.aborted, true)
  await assert.rejects(result, { name: 'AbortError' })
})

test('route unmount aborts a consumed flight and failures are not silently retried', async () => {
  const { flight, pending } = fixture()
  flight.prime(input())
  const controller = new AbortController()
  const result = flight.load(input({ signal: controller.signal }))
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  flight.prime(input())
  pending[1].reject(new Error('HTTP 503'))
  await assert.rejects(flight.load(input()), /HTTP 503/)
  assert.equal(pending.length, 2)
})

test('an already aborted consumer starts no transport', async () => {
  const { flight, pending } = fixture()
  const controller = new AbortController(); controller.abort()
  await assert.rejects(flight.load(input({ signal: controller.signal })), { name: 'AbortError' })
  assert.equal(pending.length, 0)
})

test('authorization cancellation revokes an already resolved selection during handoff', async () => {
  const { flight, pending } = fixture()
  flight.prime(input())
  pending[0].resolve(ready)
  await Promise.resolve()
  const result = flight.load(input())
  flight.cancel()
  await assert.rejects(result, { name: 'AbortError' })
})
