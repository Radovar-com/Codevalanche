import assert from 'node:assert/strict'
import test from 'node:test'
import { protectPrivatePayload, unprotectPrivatePayload, privateCookieFile } from '../lib/private-auth-cookies.mjs'

test('sesiunea de browser poate fi păstrată criptat fără plaintext, inclusiv cookie-uri de sesiune', () => {
  const source = JSON.stringify({ cookies: [{ name: 'fixture', value: 'FAKE_PRIVATE_COOKIE', domain: 'example.invalid', path: '/', expires: -1 }], note: 'probă' })
  const protectedValue = protectPrivatePayload(source)
  assert.equal(protectedValue.includes('FAKE_PRIVATE_COOKIE'), false)
  assert.equal(unprotectPrivatePayload(protectedValue), source)
  assert.throws(() => unprotectPrivatePayload(protectedValue.slice(0, -8) + 'AAAAAAAA'))
})

test('stocarea sesiunii refuză un profil străin înainte de orice acces la date', async () => {
  await assert.rejects(privateCookieFile('C:\\unowned-profile', 'chrome'))
})
