import assert from 'node:assert/strict'
import test from 'node:test'
import { readWebRemotePublicConfig, webRemoteHeaders } from '../web-remote/publicConfig.mjs'

const configured = {
  accountOrigin: 'https://account.example', publishableKey: 'sb_publishable_public-fixture',
  relayOrigin: 'https://relay.example:8443', viewerOrigin: 'http://127.0.0.1:3434',
}
const jwt = role => `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ role, exp: 4_000_000_000 })).toString('base64url')}.fixture`

test('missing public configuration keeps all endpoints empty and requires setup', () => {
  assert.deepEqual(readWebRemotePublicConfig(), { accountOrigin: '', publishableKey: '', relayOrigin: '', viewerOrigin: '', setupRequired: true })
  assert.equal(readWebRemotePublicConfig({}).setupRequired, true)
  assert.equal(Object.isFrozen(readWebRemotePublicConfig()), true)
})

test('a complete public configuration permits publishable and legacy anon keys', () => {
  assert.equal(readWebRemotePublicConfig(configured).setupRequired, false)
  assert.equal(readWebRemotePublicConfig({ ...configured, publishableKey: jwt('anon') }).setupRequired, false)
  assert.equal(readWebRemotePublicConfig({ ...configured, viewerOrigin: 'https://viewer.example/' }).viewerOrigin, 'https://viewer.example')
})

test('secret keys and privileged JWTs are refused without echoing their values', () => {
  for (const publishableKey of ['sb_secret_sensitive-fixture', jwt('service_role'), jwt('authenticated'), 'arbitrary-secret']) {
    assert.throws(() => readWebRemotePublicConfig({ ...configured, publishableKey }), error => {
      assert.equal(error.message, 'web_remote_public_config_invalid')
      assert.equal(error.message.includes(publishableKey), false)
      return true
    })
  }
})

test('partial, private, inherited and malformed configuration is refused', () => {
  for (const input of [{ accountOrigin: configured.accountOrigin }, { ...configured, token: 'private' }, [], 'text', Object.create(configured), { ...configured, setupRequired: true }]) {
    assert.throws(() => readWebRemotePublicConfig(input), /web_remote_public_config_invalid/)
  }
})

test('origins reject insecure endpoints, credentials, paths, queries and header injection', () => {
  for (const field of ['accountOrigin', 'relayOrigin', 'viewerOrigin']) {
    for (const value of ['http://public.example', 'https://u:p@host.example', 'https://host.example/path', 'https://host.example?x=1', 'https://host.example#x', 'https://host.example\r\nInjected: yes']) {
      assert.throws(() => readWebRemotePublicConfig({ ...configured, [field]: value }), /web_remote_public_config_invalid/)
    }
  }
  assert.throws(() => readWebRemotePublicConfig({ ...configured, relayOrigin: 'http://127.0.0.1:3434' }))
  assert.throws(() => readWebRemotePublicConfig({ ...configured, accountOrigin: 'http://localhost:3434' }))
})

test('HTTP CSP allows only self and the exact configured connection origins', () => {
  const headers = webRemoteHeaders(readWebRemotePublicConfig(configured))
  const csp = headers['Content-Security-Policy']
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /script-src 'self';/)
  assert.match(csp, /style-src 'self';/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.match(csp, /connect-src 'self' https:\/\/account\.example https:\/\/relay\.example:8443 wss:\/\/relay\.example:8443;/)
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*|https:;|wss:;/)
  assert.equal(headers['Cache-Control'], 'no-store')
  assert.equal(headers['X-Content-Type-Options'], 'nosniff')
  assert.equal(headers['Referrer-Policy'], 'no-referrer')
  assert.match(webRemoteHeaders(readWebRemotePublicConfig())['Content-Security-Policy'], /connect-src 'self';/)
})

test('style nonces cannot inject headers or grant inline script permission', () => {
  for (const styleNonce of ['', 'fixed', 'a'.repeat(43) + '=\r\nX-Injected: true', '\" onload=alert(1)', 1]) {
    assert.throws(() => webRemoteHeaders(configured, { styleNonce }), /web_remote_style_nonce_invalid/)
  }
  const csp = webRemoteHeaders(configured, {styleNonce: 'a'.repeat(43)+'='})['Content-Security-Policy']
  assert.match(csp, /script-src 'self'; script-src-attr 'none';/)
  assert.match(csp, /style-src-attr 'none';/)
})
