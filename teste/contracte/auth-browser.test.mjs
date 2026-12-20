import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptsAuthRequest, privateAuthPageState } from '../lib/auth-browser.mjs'

test('autentificarea acceptă numai cererea proaspătă a instanței de test deținute', () => {
  const owner={pid:123,runId:'fixture-001',startedAt:1000}
  const request={pid:123,runId:'fixture-001',requestId:'request-001',createdAtEpochMs:1100,url:'https://example.invalid/signin'}
  assert.equal(acceptsAuthRequest(request,owner,new Set()),true)
  for(const value of [{pid:124},{runId:'other'},{createdAtEpochMs:1},{url:'file:///C:/private'},{url:'http://example.invalid/signin'},{url:'javascript:alert(1)'}]) {
    assert.equal(acceptsAuthRequest({...request,...value},owner,new Set()),false)
  }
  assert.equal(acceptsAuthRequest(request,owner,new Set(['request-001'])),false)
})

test('diagnosticul autentificării proiectează exclusiv valori booleene, fără text sau adrese', async () => {
  const locator = visible => ({ count: async () => visible ? 1 : 0, first() { return this }, isVisible: async () => visible })
  const page = {
    locator: selector => locator(selector.includes('password')),
    getByRole: () => locator(true),
  }
  assert.deepEqual(await privateAuthPageState(page), { emailField: false, passwordField: true, challenge: false, continueButton: true })
})

test('câmpurile ascunse nu sunt raportate ca formular de login vizibil', async () => {
  const hidden = { count: async () => 1, first() { return this }, isVisible: async () => false }
  const page = { locator: () => hidden, getByRole: () => hidden }
  assert.deepEqual(await privateAuthPageState(page), { emailField: false, passwordField: false, challenge: false, continueButton: false })
})
