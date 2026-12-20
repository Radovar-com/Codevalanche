import assert from 'node:assert/strict'
import test from 'node:test'
import { sealAccountLogin, openAccountLogin, loginMatchesOrigin } from '../lib/private-account-login.mjs'

test('loginul dedicat este criptat DPAPI și nu poate fi folosit pe altă origine', () => {
  const input = { origin: 'https://example.invalid', issuer: 'https://issuer.invalid', subject: 'QA_SUBJECT', password: 'FAKE_PRIVATE_VALUE_șț' }
  const sealed = sealAccountLogin(input)
  assert.equal(sealed.includes(input.subject), false)
  assert.equal(sealed.includes(input.password), false)
  const opened = openAccountLogin(sealed)
  assert.equal(loginMatchesOrigin(opened, input.origin, input.issuer), true)
  assert.equal(loginMatchesOrigin(opened, 'https://other.invalid', input.issuer), false)
  assert.equal(loginMatchesOrigin(opened, input.origin, 'https://other.invalid'), false)
  assert.deepEqual(opened, { schema: 'playlist.private-account-login.v1', ...input })
})

test('inputurile goale sau originile nesigure nu devin fixture-uri valide', () => {
  for (const patch of [{ subject: '' }, { password: '' }, { origin: 'http://example.invalid' }, { origin: 'https://example.invalid/path' }]) {
    assert.throws(() => sealAccountLogin({ origin: 'https://example.invalid', issuer: 'https://issuer.invalid', subject: 'QA_SUBJECT', password: 'FAKE_PRIVATE_VALUE', ...patch }))
  }
})
