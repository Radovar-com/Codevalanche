import test from 'node:test'
import assert from 'node:assert/strict'
import { createTextDeltaProducer, diffCatalogText, readTextDeltaRequest } from '../desktop/bridge/webRemoteTextDelta.mjs'
import { createWebRemoteTextDeltaReader, readWebRemoteCatalog } from '../web-remote/textDelta.mjs'

const conversation = (id, messages, extra = {}) => ({ id, workspaceId: 'workspace_a', title: `Conversation ${id}`, modelId: 'codex:gpt-6.1', permissionMode: ':read-only', updatedAt: '2026-12-17T10:00:00Z', ...extra, messages })
const message = (id, role, body) => ({ id, role, body, createdAt: '2026-12-17T10:00:00Z' })
const catalog = answer => ({ ok: true, workspaces: [{ id: 'workspace_a', rootDir: 'C:/work/project' }], conversations: [
  conversation('conversation_a', [message('m_user', 'user', 'Explain the relay.'), message('m_agent', 'assistant', answer)]),
], defaults: { workspaceRoot: null, modelId: null } })
const upstream = value => ({ status: 200, text: JSON.stringify(value) })

test('a capable client gets one snapshot, then only the appended text with its offset', () => {
  const producer = createTextDeltaProducer()
  const first = JSON.parse(producer.encode('browser_a', { base: null }, upstream(catalog('The relay'))).text)
  assert.equal(first.textDelta.v, 1)
  assert.match(first.textDelta.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(first.conversations[0].messages[1].body, 'The relay')
  const second = JSON.parse(producer.encode('browser_a', { base: first.textDelta.fingerprint }, upstream(catalog('The relay forwards packets'))).text)
  assert.deepEqual(second, { ok: true, textDelta: { v: 1, base: first.textDelta.fingerprint, fingerprint: second.textDelta.fingerprint,
    deltas: [{ conversationId: 'conversation_a', messageId: 'm_agent', partId: 'body', offset: 9, text: ' forwards packets' }] } })
  const idle = JSON.parse(producer.encode('browser_a', { base: second.textDelta.fingerprint }, upstream(catalog('The relay forwards packets'))).text)
  assert.deepEqual(idle.textDelta.deltas, [])
})

test('edits, truncations, new messages and other field changes send the full snapshot', () => {
  const before = catalog('Hello world')
  assert.equal(diffCatalogText(before, catalog('Hello there')), null, 'edit')
  assert.equal(diffCatalogText(before, catalog('Hello')), null, 'truncation')
  const added = catalog('Hello world'); added.conversations[0].messages.push(message('m_next', 'user', 'More'))
  assert.equal(diffCatalogText(before, added), null, 'new message')
  const renamed = catalog('Hello world!'); renamed.conversations[0].title = 'Renamed'
  assert.equal(diffCatalogText(before, renamed), null, 'title')
  const status = catalog('Hello world!'); status.conversations[0].messages[1].outcome = 'failed'
  assert.equal(diffCatalogText(before, status), null, 'message field')
  const producer = createTextDeltaProducer()
  const first = JSON.parse(producer.encode('browser_a', { base: null }, upstream(before)).text)
  const edited = JSON.parse(producer.encode('browser_a', { base: first.textDelta.fingerprint }, upstream(catalog('Hello there'))).text)
  assert.equal(edited.conversations[0].messages[1].body, 'Hello there')
  assert.equal('deltas' in edited.textDelta, false)
})

test('a stale or unknown base, an error answer and a client that did not ask never receive a delta', () => {
  const producer = createTextDeltaProducer()
  const first = JSON.parse(producer.encode('browser_a', { base: null }, upstream(catalog('A'))).text)
  const stale = JSON.parse(producer.encode('browser_a', { base: 'f'.repeat(64) }, upstream(catalog('AB'))).text)
  assert.equal('deltas' in stale.textDelta, false)
  const other = JSON.parse(producer.encode('browser_b', { base: first.textDelta.fingerprint }, upstream(catalog('ABC'))).text)
  assert.equal('deltas' in other.textDelta, false)
  const failed = { status: 503, text: '{"ok":false}' }
  assert.equal(producer.encode('browser_a', { base: null }, failed), failed)
  const plain = upstream(catalog('ABCD'))
  assert.equal(producer.encode('browser_a', null, plain), plain)
  assert.equal(readTextDeltaRequest('/companion/options'), null)
  assert.equal(readTextDeltaRequest('/companion/options?textDelta=2'), null)
  assert.deepEqual(readTextDeltaRequest('/companion/options?textDelta=1&base=bad'), { base: null })
})

test('reads closer than 50 ms are paced so appended text is coalesced', async () => {
  let clock = 1000
  const waits = []
  const producer = createTextDeltaProducer({ now: () => clock, sleep: async ms => { waits.push(ms); clock += ms } })
  await producer.pace('browser_a')
  producer.encode('browser_a', { base: null }, upstream(catalog('A')))
  clock += 20
  await producer.pace('browser_a')
  assert.deepEqual(waits, [30])
  clock += 80
  await producer.pace('browser_a')
  assert.deepEqual(waits, [30])
})

test('the reader appends only at the matching offset, asks for a snapshot on a mismatch and turns deltas off after two in a row', () => {
  const producer = createTextDeltaProducer(), reader = createWebRemoteTextDeltaReader()
  assert.equal(reader.path(), '/companion/options?textDelta=1')
  const read = text => reader.read(JSON.parse(text))
  const first = read(producer.encode('browser_a', readTextDeltaRequest(reader.path()), upstream(catalog('One'))).text)
  assert.equal(first.catalog.conversations[0].messages[1].body, 'One')
  assert.match(reader.path(), /^\/companion\/options\?textDelta=1&base=[a-f0-9]{64}$/)
  const next = read(producer.encode('browser_a', readTextDeltaRequest(reader.path()), upstream(catalog('One two'))).text)
  assert.equal(next.catalog.conversations[0].messages[1].body, 'One two')
  assert.equal('textDelta' in next.catalog, false)
  const base = reader.path().split('base=')[1]
  const wrongOffset = { ok: true, textDelta: { v: 1, base, fingerprint: 'a'.repeat(64), deltas: [{ conversationId: 'conversation_a', messageId: 'm_agent', partId: 'body', offset: 3, text: '!' }] } }
  assert.deepEqual(reader.read(wrongOffset), { resnapshot: true })
  assert.equal(reader.path(), '/companion/options?textDelta=1', 'a mismatch asks for a snapshot')
  assert.deepEqual(reader.read({ ok: true, textDelta: { v: 1, base, fingerprint: 'b'.repeat(64), deltas: [] } }), { resnapshot: true })
  assert.equal(reader.enabled, false)
  assert.equal(reader.path(), '/companion/options', 'two consecutive mismatches fall back to full updates')
  const full = reader.read(catalog('Full again'))
  assert.equal(full.catalog.conversations[0].messages[1].body, 'Full again')
})

test('one good delta between mismatches resets the count; a PC without deltas keeps working', () => {
  const producer = createTextDeltaProducer(), reader = createWebRemoteTextDeltaReader()
  const step = answer => reader.read(JSON.parse(producer.encode('browser_a', readTextDeltaRequest(reader.path()), upstream(catalog(answer))).text))
  step('a')
  assert.deepEqual(reader.read({ ok: true, textDelta: { v: 1, base: 'c'.repeat(64), fingerprint: 'd'.repeat(64), deltas: [] } }), { resnapshot: true })
  step('ab'); step('abc')
  assert.deepEqual(reader.read({ ok: true, textDelta: { v: 1, base: 'c'.repeat(64), fingerprint: 'd'.repeat(64), deltas: [] } }), { resnapshot: true })
  assert.equal(reader.enabled, true)
  const old = createWebRemoteTextDeltaReader()
  assert.equal(old.read(catalog('legacy')).catalog.conversations[0].messages[1].body, 'legacy')
  assert.equal(old.path(), '/companion/options?textDelta=1')
})

test('readWebRemoteCatalog re-reads a snapshot at once when a delta does not fit', async () => {
  const reader = createWebRemoteTextDeltaReader(), paths = []
  let answer = 0
  const responses = [
    { status: 200, body: { ...catalog('x'), textDelta: { v: 1, fingerprint: 'e'.repeat(64) } } },
    { status: 200, body: { ok: true, textDelta: { v: 1, base: 'e'.repeat(64), fingerprint: 'f'.repeat(64), deltas: [{ conversationId: 'conversation_a', messageId: 'm_agent', partId: 'body', offset: 9, text: 'y' }] } } },
    { status: 200, body: { ...catalog('xy'), textDelta: { v: 1, fingerprint: '1'.repeat(64) } } },
  ]
  const request = async path => { paths.push(path); return responses[answer++] }
  await readWebRemoteCatalog(reader, request)
  const second = await readWebRemoteCatalog(reader, request)
  assert.equal(second.body.conversations[0].messages[1].body, 'xy')
  assert.deepEqual(paths, ['/companion/options?textDelta=1', `/companion/options?textDelta=1&base=${'e'.repeat(64)}`, '/companion/options?textDelta=1'])
})

/** The independent lab fixture: 600 chunks of 64 ASCII bytes at 10 updates/s, every update delivered to the second client. */
test('lab fixture: one minute of 64-byte chunks at 10 updates/s to a second client', t => {
  const history = Array.from({ length: 12 }, (_, c) => conversation(`conversation_${c}`, Array.from({ length: 8 }, (_, m) => message(`c${c}_m${m}`, m % 2 ? 'assistant' : 'user', 'x'.repeat(m % 2 ? 1400 : 250)))))
  let answer = ''
  const text = () => JSON.stringify({ ok: true, workspaces: [{ id: 'workspace_a', rootDir: 'C:/work/project' }],
    conversations: [conversation('conversation_live', [message('live_user', 'user', 'Stream please.'), message('live_agent', 'assistant', answer)]), ...history], defaults: { workspaceRoot: null, modelId: null } })
  const producer = createTextDeltaProducer({ sleep: async () => {} }), reader = createWebRemoteTextDeltaReader()
  let full = 0, delta = 0, held
  for (let chunk = 0; chunk < 600; chunk++) {
    answer += String(chunk % 10).repeat(63) + '\n'
    const plain = text()
    full += Buffer.byteLength(plain)
    const out = producer.encode('lab_client', readTextDeltaRequest(reader.path()), { status: 200, text: plain })
    delta += Buffer.byteLength(out.text)
    held = reader.read(JSON.parse(out.text)).catalog
  }
  assert.deepEqual(held, JSON.parse(text()))
  t.diagnostic(`lab fixture bytes/minute: full ${full}, text delta ${delta} (${(full / delta).toFixed(0)}x less); catalog at start ${Buffer.byteLength(JSON.stringify({ history }))} bytes`)
  assert.ok(delta * 20 < full)
})
