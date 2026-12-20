import assert from 'node:assert/strict'
import test from 'node:test'
import { admittedPolicy } from '../specs/areas/b-policy.mjs'

const full = { contractId: 'codex', value: ':danger-full-access', native: { permissions: ':danger-full-access' } }
const ask = { contractId: 'codex', value: ':read-only', native: { permissions: ':read-only' } }
const requested = policy => ({ kind: 'tool.requested', payload: { input: { nativePermission: policy } } })

test('mesajul normal conservă politica în cererea efectivă de tool, fără queueRequest', () => {
  assert.deepEqual(admittedPolicy({ state: { workspace: {} }, events: [requested(full)] }), full)
})
test('cererea din coadă și invocarea trebuie să aibă aceeași politică exactă', () => {
  assert.deepEqual(admittedPolicy({ state: { workspace: { queueRequest: { nativePermission: full } } }, events: [requested(full)] }), full)
  assert.throws(() => admittedPolicy({ state: { workspace: { queueRequest: { nativePermission: ask } } }, events: [requested(full)] }))
})
test('conflictele și lipsa dovezii nu sunt înlocuite cu politica așteptată', () => {
  assert.throws(() => admittedPolicy({ events: [requested(full), requested(ask)] }))
  assert.equal(admittedPolicy({ state: { workspace: {} }, events: [] }), undefined)
})
