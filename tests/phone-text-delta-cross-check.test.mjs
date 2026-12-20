/**
 * Cross-check vectors for the Rust port of the catalog text-delta encoder
 * (crate codevalanche-phone-bridge, events/text_delta.rs). The Node encoder
 * is the specification: this test replays a fixed script through it and
 * requires the committed vectors to equal its output byte for byte; the
 * Rust test `c_text_delta_node_vectors.rs` replays the same file and must
 * produce the same bytes. Regenerate after a deliberate change with
 * UPDATE_TEXT_DELTA_VECTORS=1.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createTextDeltaProducer, readPhoneTextDeltaQuery } from '../desktop/bridge/webRemoteTextDelta.mjs'

const VECTORS = new URL('../desktop/native/rust/codevalanche-phone-bridge/tests/fixtures/text_delta_node_vectors.json', import.meta.url)

const message = (id, role, body, extra = {}) => ({ id, role, body, createdAt: '2026-12-17T10:00:00Z', ...extra })
function catalog(answer, { title = 'Relay', extraMessage = false, second = 'Second answer' } = {}) {
  return { ok: true, workspaces: [{ id: 'w1', rootDir: 'C:/work/project', name: 'Proiect' }], conversations: [
    { id: 'c1', workspaceId: 'w1', title, modelId: 'codex:gpt-6.1', pinned: false, updatedAt: '2026-12-17T10:00:00Z', messages: [
      message('m1', 'user', 'Explică releul, te rog: "quotes", \\back\\slash, tab\tand <\/script>.', { attachments: [{ id: 'a1', fileName: 'x.png', sizeBytes: 1234 }] }),
      message('m2', 'assistant', answer, { modelId: 'codex:gpt-6.1' }),
      ...(extraMessage ? [message('m3', 'user', 'More')] : []),
    ] },
    { id: 'c2', workspaceId: 'w1', title: 'Other', messages: [message('m4', 'assistant', second)] },
  ], defaults: { workspaceRoot: null, modelId: null }, messageHistory: { maxResponseBytes: 16777216, truncated: false, omittedMessageCount: 0 } }
}

/** The script: [client, base reference, upstream status, upstream value]. A base of
 * 'last' means the fingerprint this client last received; null asks for a snapshot. */
function script() {
  const steps = []
  const add = (client, base, status, value) => steps.push({ client, base, status, text: typeof value === 'string' ? value : JSON.stringify(value) })
  add('phone_a', null, 200, catalog('Salut'))
  add('phone_a', 'last', 200, catalog('Salut, lume'))
  add('phone_a', 'last', 200, catalog('Salut, lume'))
  add('phone_a', 'last', 200, catalog('Salut, lume 😀 ș ț', { second: 'Second answer grows' }))
  add('phone_a', 'last', 200, catalog('Salut, lume 😀 ș ț\n\u2028 "q" \\ end', { second: 'Second answer grows' }))
  add('phone_a', 'last', 200, catalog('Salut, lume 😀 ș ț\n\u2028 "q" \\ end', { title: 'Renamed' }))
  add('phone_a', 'last', 200, catalog('Salut, lume 😀 ș ț\n\u2028 "q" \\ end!', { title: 'Renamed', extraMessage: true }))
  add('phone_a', 'last', 200, catalog('Salut', { title: 'Renamed', extraMessage: true }))
  add('phone_a', 'f'.repeat(64), 200, catalog('Salut again', { title: 'Renamed', extraMessage: true }))
  add('phone_a', 'last', 503, { ok: false, error: 'upstream' })
  add('phone_a', 'last', 200, { ok: false, error: 'not ready' })
  add('phone_a', 'last', 200, 'not json')
  add('phone_a', 'last', 200, { ok: true, workspaces: [] })
  for (let n = 0; n < 9; n++) add(`browser_${n}`, null, 200, catalog(`Client ${n}`))
  add('browser_0', 'last', 200, catalog('Client 0 later'))
  add('browser_8', 'last', 200, catalog('Client 8 later'))
  return steps
}

function run() {
  const producer = createTextDeltaProducer(), held = new Map()
  return script().map(step => {
    const base = step.base === 'last' ? (held.get(step.client) ?? null) : step.base
    const out = producer.encode(step.client, { base }, { status: step.status, text: step.text })
    try { const marker = JSON.parse(out.text).textDelta; if (marker?.fingerprint) held.set(step.client, marker.fingerprint) } catch { /* passthrough */ }
    return { client: step.client, base, status: step.status, text: step.text, expected: out.text }
  })
}

const QUERIES = ['', 'wait=500&fingerprint=', 'textDelta=1', `textDelta=1&base=${'a'.repeat(64)}`, `wait=500&fingerprint=${'b'.repeat(64)}&textDelta=1&base=${'b'.repeat(64)}`,
  'textDelta=2', 'textDelta=1&base=xyz', `base=${'a'.repeat(64)}`, 'textDelta=1&textDelta=1', `textDelta=1&base=${'a'.repeat(64)}&base=${'a'.repeat(64)}`, `textDelta=1&base=${'A'.repeat(64)}`]

test('the committed Rust cross-check vectors equal the Node encoder output', async () => {
  const current = { steps: run(), queries: QUERIES.map(query => ({ query, expected: readPhoneTextDeltaQuery(new URLSearchParams(query)) })) }
  const text = JSON.stringify(current, null, 1) + '\n'
  if (process.env.UPDATE_TEXT_DELTA_VECTORS === '1') await writeFile(VECTORS, text)
  assert.equal((await readFile(VECTORS, 'utf8')).replace(/\r\n/g, '\n'), text)
  assert.ok(current.steps.some(step => JSON.parse(step.expected).textDelta?.deltas?.length), 'the script exercises real deltas')
})
