import assert from 'node:assert/strict'
import test from 'node:test'
import { webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const module = await import('../web-remote/auth.mjs').catch(() => ({}))
const accountOrigin = 'https://account.invalid', viewerOrigin = 'https://viewer.invalid'
const userId = '11111111-1111-4111-8111-111111111111', sessionId = '22222222-2222-4222-8222-222222222222'
const factorId = '33333333-3333-4333-8333-333333333333'
const baseTime = 1_900_000_000_000
const jwt = (claims = {}) => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId, exp: baseTime / 1000 + 3600, aal: 'aal1', ...claims })).toString('base64url'), 'fixture-signature'].join('.')
const grant = (overrides = {}) => ({ access_token: jwt(), refresh_token: 'private-refresh-one', token_type: 'bearer', expires_in: 3600, ...overrides })
const factor = (type = 'totp', status = 'verified') => ({ id: factorId, factor_type: type, status, created_at: '2030-01-01', updated_at: '2030-01-01' })
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function harness(handler, overrides = {}) {
  assert.equal(typeof module.WebRemoteAccountAuth, 'function', 'authentication implementation is missing')
  let time = baseTime, attempt = null, forgotten = 0
  const calls = [], saved = []
  const keyStore = { async saveOAuthAttempt(value) { attempt = structuredClone(value); saved.push(structuredClone(value)) }, async takeOAuthAttempt() { const value = attempt; attempt = null; return value }, async forgetKeys() { attempt = null; forgotten++ } }
  const fetchImplementation = async (url, options) => { const call = { url: String(url), ...options, body: options.body ? JSON.parse(options.body) : undefined }; calls.push(call); return handler(call, calls.length) }
  const auth = new module.WebRemoteAccountAuth({ accountOrigin, viewerOrigin, publishableKey: 'sb_publishable_fixture', cryptoProvider: webcrypto, keyStore, fetchImplementation, now: () => time, ...overrides })
  return { auth, calls, saved, keyStore, setTime: value => { time = value }, get forgotten() { return forgotten } }
}
const signedIn = call => call.url.includes('/token?') ? Response.json(grant()) : Response.json({ id: userId, factors: [] })

test('password authentication exposes only public status and private transport credentials', async () => {
  const h = harness(signedIn)
  assert.deepEqual(h.auth.state, { status: 'signed-out' })
  await h.auth.signIn('person@example.invalid', 'private-password')
  assert.deepEqual(h.auth.state, { status: 'ready' })
  assert.deepEqual(await h.auth.credentials(), { token: jwt(), sessionId, userId })
  assert.equal(h.calls[0].url, accountOrigin + '/auth/v1/token?grant_type=password')
  assert.deepEqual(h.calls[0].body, { email: 'person@example.invalid', password: 'private-password' })
  assert.equal(h.calls[1].url, accountOrigin + '/auth/v1/user')
  assert.equal(h.calls[1].headers.Authorization, 'Bearer ' + jwt())
  assert.deepEqual(h.saved, [])
  for (const call of h.calls) {
    assert.equal(call.credentials, 'omit'); assert.equal(call.redirect, 'error'); assert.equal(call.referrerPolicy, 'no-referrer'); assert.equal(call.cache, 'no-store')
    assert.equal(call.signal instanceof AbortSignal, true)
    assert.equal(call.url.includes('private-'), false)
  }
})

for (const type of ['totp', 'phone']) test(`verified ${type} cannot silently skip MFA and uses the existing challenge endpoints`, async () => {
  const h = harness(call => {
    if (call.url.endsWith('/user')) return Response.json({ id: userId, factors: [factor(type)] })
    if (call.url.endsWith('/challenge')) return Response.json({ id: 'challenge-one', expires_at: baseTime / 1000 + 300 })
    if (call.url.endsWith('/verify')) return Response.json(grant({ access_token: jwt({ aal: 'aal2' }), refresh_token: 'private-refresh-two' }))
    return Response.json(grant())
  })
  await h.auth.signIn('person@example.invalid', 'private-password')
  assert.deepEqual(h.auth.state, { status: 'mfa', factorType: type })
  assert.equal(h.calls.filter(call => call.url.endsWith('/challenge')).length, type === 'phone' ? 1 : 0, 'phone must send its SMS before sign-in returns')
  await assert.rejects(h.auth.credentials(), /^Error: web_remote_auth_required$/)
  await h.auth.verifyMfa('123456')
  assert.deepEqual(h.auth.state, { status: 'ready' })
  assert.equal((await h.auth.credentials()).token, jwt({ aal: 'aal2' }))
  const challenge = h.calls.find(call => call.url.endsWith('/challenge'))
  assert.equal(challenge.url, accountOrigin + '/auth/v1/factors/' + factorId + '/challenge')
  assert.deepEqual(challenge.body, type === 'phone' ? { channel: 'sms' } : {})
  assert.equal(h.calls.filter(call => call.url.endsWith('/challenge')).length, 1, 'verification must not send a second SMS')
  assert.deepEqual(h.calls.find(call => call.url.endsWith('/verify')).body, { challenge_id: 'challenge-one', code: '123456' })
})

test('phone sign-in refuses malformed SMS challenge identifiers before exposing MFA state', async () => {
  for (const id of [undefined, '', 'private/challenge', 'x'.repeat(129), 123]) {
    const h = harness(call => Response.json(call.url.endsWith('/user') ? { id: userId, factors: [factor('phone')] } : call.url.endsWith('/challenge') ? { id } : grant()))
    await assert.rejects(h.auth.signIn('person@example.invalid', 'private-password'), /^Error: web_remote_auth_failed$/)
    assert.deepEqual(h.auth.state, { status: 'signed-out' })
    await assert.rejects(h.auth.verifyMfa('123456'))
    assert.equal(h.calls.some(call => call.url.endsWith('/verify')), false)
  }
})

test('logout and dispose fence a phone sign-in waiting for its SMS challenge', async () => {
  for (const action of ['signOut', 'dispose']) {
    const pending = deferred(), started = deferred()
    const h = harness(call => {
      if (call.url.endsWith('/challenge')) { started.resolve(); return pending.promise }
      return Response.json(call.url.endsWith('/user') ? { id: userId, factors: [factor('phone')] } : grant())
    })
    const login = h.auth.signIn('person@example.invalid', 'private-password')
    await Promise.race([started.promise, login.then(() => assert.fail('phone challenge must precede sign-in completion'))])
    assert.deepEqual(h.auth.state, { status: 'signed-out' })
    const rejected = assert.rejects(login, /^Error: web_remote_auth_failed$/)
    if (action === 'dispose') h.auth.dispose()
    else await assert.rejects(h.auth.signOut(), /^Error: web_remote_sign_out_unconfirmed$/)
    assert.equal(h.calls.find(call => call.url.endsWith('/challenge')).signal.aborted, true)
    pending.resolve(Response.json({ id: 'late-private-challenge' })); await rejected
    assert.deepEqual(h.auth.state, { status: 'signed-out' })
    await assert.rejects(h.auth.credentials())
    await assert.rejects(h.auth.verifyMfa('123456'))
    assert.equal(h.calls.some(call => call.url.endsWith('/verify')), false)
  }
})

test('a fresh phone sign-in requests a fresh SMS and verifies only the latest private challenge', async () => {
  let challengeCount = 0
  const h = harness(call => {
    if (call.url.endsWith('/user')) return Response.json({ id: userId, factors: [factor('phone')] })
    if (call.url.endsWith('/challenge')) return Response.json({ id: 'challenge-' + ++challengeCount })
    if (call.url.endsWith('/verify')) return Response.json(grant({ access_token: jwt({ aal: 'aal2' }) }))
    return Response.json(grant())
  })
  await h.auth.signIn('person@example.invalid', 'private-password')
  await h.auth.signIn('person@example.invalid', 'private-password')
  assert.equal(challengeCount, 2)
  assert.deepEqual(h.auth.state, { status: 'mfa', factorType: 'phone' })
  await h.auth.verifyMfa('123456')
  assert.equal(challengeCount, 2)
  assert.deepEqual(h.calls.find(call => call.url.endsWith('/verify')).body, { challenge_id: 'challenge-2', code: '123456' })
  assert.equal(h.auth.state.status, 'ready')
})

test('unknown or malformed verified factors fail closed even beside a supported factor', async () => {
  for (const factors of [[factor(), factor('webauthn')], [factor('totp', 'unexpected')], 'invalid']) {
    const h = harness(call => Response.json(call.url.includes('/token?') ? grant() : { id: userId, factors }))
    await assert.rejects(h.auth.signIn('person@example.invalid', 'private-password'), /^Error: web_remote_auth_failed$/)
    assert.deepEqual(h.auth.state, { status: 'signed-out' })
    await assert.rejects(h.auth.credentials())
  }
})

test('MFA verification cannot promote an aal1 grant and an unverified factor does not require MFA', async () => {
  const h = harness(call => Response.json(call.url.endsWith('/user') ? { id: userId, factors: [factor()] } : call.url.endsWith('/challenge') ? { id: 'challenge-one' } : grant()))
  await h.auth.signIn('person@example.invalid', 'private-password')
  await assert.rejects(h.auth.verifyMfa('123456'), /^Error: web_remote_auth_failed$/)
  await assert.rejects(h.auth.credentials())
  const unverified = harness(call => Response.json(call.url.endsWith('/user') ? { id: userId, factors: [factor('totp', 'unverified')] } : grant()))
  await unverified.auth.signIn('person@example.invalid', 'private-password')
  assert.equal(unverified.auth.state.status, 'ready')
})

test('refresh rotates private tokens, coalesces concurrent refreshes, and rechecks verified factors', async () => {
  let refresh = 0
  const h = harness(call => {
    if (call.url.endsWith('/user')) return Response.json({ id: userId, factors: [] })
    if (call.url.endsWith('grant_type=refresh_token')) {
      refresh++
      assert.equal(call.body.refresh_token, refresh === 1 ? 'private-refresh-one' : 'private-refresh-two')
      return Response.json(grant({ access_token: jwt({ exp: baseTime / 1000 + 3600 * (refresh + 1) }), refresh_token: refresh === 1 ? 'private-refresh-two' : 'private-refresh-three' }))
    }
    return Response.json(grant())
  })
  await h.auth.signIn('person@example.invalid', 'private-password')
  h.setTime(baseTime + 3590_000)
  const results = await Promise.all([h.auth.credentials(), h.auth.credentials()])
  assert.deepEqual(results[0], results[1]); assert.equal(refresh, 1)
  h.setTime(baseTime + 7190_000)
  await h.auth.credentials()
  assert.equal(refresh, 2); assert.equal(h.calls.filter(call => call.url.endsWith('/user')).length, 3)
  assert.deepEqual(h.saved, [])
})

test('a newly verified factor during refresh locks credentials behind MFA', async () => {
  let userReads = 0
  const h = harness(call => Response.json(call.url.endsWith('/user') ? { id: userId, factors: ++userReads === 1 ? [] : [factor()] } : grant({ access_token: jwt({ exp: baseTime / 1000 + 7200 }) })))
  await h.auth.signIn('person@example.invalid', 'private-password')
  h.setTime(baseTime + 3590_000)
  await assert.rejects(h.auth.credentials(), /^Error: web_remote_auth_required$/)
  assert.deepEqual(h.auth.state, { status: 'mfa', factorType: 'totp' })
})

test('Google redirect uses real PKCE S256 and a five-minute single-use encrypted-store attempt', async () => {
  const h = harness(signedIn)
  const url = new URL(await h.auth.beginGoogleRedirect())
  assert.equal(url.origin + url.pathname, accountOrigin + '/auth/v1/authorize')
  assert.equal(url.searchParams.get('provider'), 'google')
  assert.equal(url.searchParams.get('code_challenge_method'), 's256')
  assert.equal(h.saved.length, 1)
  const attempt = h.saved[0]
  assert.deepEqual(Object.keys(attempt).sort(), ['expiresAt', 'redirectUri', 'state', 'verifier'])
  assert.equal(attempt.expiresAt, baseTime + 300_000)
  assert.equal(attempt.redirectUri, viewerOrigin + '/oauth/callback?state=' + attempt.state)
  assert.equal(url.searchParams.get('redirect_to'), attempt.redirectUri)
  const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(attempt.verifier))).toString('base64url')
  assert.equal(url.searchParams.get('code_challenge'), digest)
  assert.equal(url.href.includes(attempt.verifier), false)
  await h.auth.completeOAuthCallback(attempt.redirectUri + '&code=short-code')
  assert.deepEqual(h.auth.state, { status: 'ready' })
  const exchange = h.calls.find(call => call.url.endsWith('grant_type=pkce'))
  assert.deepEqual(exchange.body, { auth_code: 'short-code', code_verifier: attempt.verifier })
  await assert.rejects(h.auth.completeOAuthCallback(attempt.redirectUri + '&code=short-code'), /^Error: web_remote_auth_failed$/)
  assert.equal(h.calls.filter(call => call.url.endsWith('grant_type=pkce')).length, 1)
})

test('OAuth rejects wrong origin, path, state, duplicate query, fragment, and expired attempts before exchange', async () => {
  for (const change of [url => url.replace(viewerOrigin, 'https://evil.invalid'), url => url.replace('/oauth/callback', '/other'), url => url.replace('state=', 'state=wrong'), url => url + '&state=duplicate', url => url + '#access_token=private', url => url.replace('https://', 'https://user:password@')]) {
    const h = harness(signedIn); await h.auth.beginGoogleRedirect()
    const callback = h.saved[0].redirectUri + '&code=short-code'
    await assert.rejects(h.auth.completeOAuthCallback(change(callback)), /^Error: web_remote_auth_failed$/)
    await assert.rejects(h.auth.completeOAuthCallback(callback))
    assert.equal(h.calls.length, 0)
  }
  const h = harness(signedIn); await h.auth.beginGoogleRedirect(); h.setTime(baseTime + 300_001)
  await assert.rejects(h.auth.completeOAuthCallback(h.saved[0].redirectUri + '&code=short-code'))
  assert.equal(h.calls.length, 0)
})

test('sign-out ends only this browser account session, clears keys, and requires explicit revocation confirmation', async () => {
  for (const confirmed of [true, false]) {
    const h = harness(call => call.url.includes('/functions/') ? Response.json({ ok: confirmed }) : signedIn(call))
    await h.auth.signIn('person@example.invalid', 'private-password')
    if (confirmed) await h.auth.signOut()
    else await assert.rejects(h.auth.signOut(), /^Error: web_remote_sign_out_unconfirmed$/)
    const revocations = h.calls.filter(call => call.url.includes('/functions/'))
    assert.deepEqual(revocations.map(call => call.body), [{ action: 'sign-out-current' }], 'the desktop app and phones on the same account stay signed in')
    assert.equal(revocations.every(call => call.url === accountOrigin + '/functions/v1/codevalanche-account'), true)
    assert.equal(h.forgotten, 1); assert.deepEqual(h.auth.state, { status: 'signed-out' })
    await assert.rejects(h.auth.credentials())
  }
})

test('logout and dispose abort pending sign-in and cannot be undone by late responses', async () => {
  for (const action of ['signOut', 'dispose']) {
    const pending = deferred(), started = deferred()
    const h = harness(call => { started.resolve(); return pending.promise })
    const login = h.auth.signIn('person@example.invalid', 'private-password')
    await started.promise
    const rejected = assert.rejects(login, /^Error: web_remote_auth_failed$/)
    if (action === 'signOut') await assert.rejects(h.auth[action](), /^Error: web_remote_sign_out_unconfirmed$/)
    else h.auth.dispose()
    assert.equal(h.calls[0].signal.aborted, true)
    pending.resolve(Response.json(grant())); await rejected
    assert.deepEqual(h.auth.state, { status: 'signed-out' }); await assert.rejects(h.auth.credentials())
  }
})

test('a newer sign-in wins over an older request and dispose blocks every new login', async () => {
  const pending = deferred(), started = deferred()
  const h = harness((call, count) => { if (count === 1) { started.resolve(); return pending.promise } return signedIn(call) })
  const first = h.auth.signIn('first@example.invalid', 'private-one'); await started.promise
  const rejected = assert.rejects(first)
  await h.auth.signIn('second@example.invalid', 'private-two')
  pending.resolve(Response.json(grant())); await rejected
  assert.equal(h.auth.state.status, 'ready')
  h.auth.dispose(); await assert.rejects(h.auth.signIn('third@example.invalid', 'private-three'))
  assert.deepEqual(h.auth.state, { status: 'signed-out' })
})

test('configuration rejects dangerous origins and privileged keys while allowing loopback viewer development', () => {
  for (const value of ['http://account.invalid', 'https://name:pass@account.invalid', 'https://account.invalid/path', 'https://account.invalid?x', 'https://account.invalid#x', 'https://account.invalid?', 'https://account.invalid#', 'https:account.invalid']) assert.throws(() => harness(signedIn, { accountOrigin: value }), /^Error: web_remote_auth_configuration$/)
  for (const value of ['http://viewer.invalid', 'https://viewer.invalid/path', 'https://viewer.invalid?x', 'https://name:pass@viewer.invalid']) assert.throws(() => harness(signedIn, { viewerOrigin: value }), /^Error: web_remote_auth_configuration$/)
  for (const value of ['sb_secret_private', jwt({ role: 'service_role' }), 'arbitrary-key', 'sb_publishable_bad\r\n']) assert.throws(() => harness(signedIn, { publishableKey: value }), /^Error: web_remote_auth_configuration$/)
  for (const value of ['http://127.0.0.1:3434', 'http://localhost:3434', 'http://[::1]:3434']) assert.equal(harness(signedIn, { viewerOrigin: value }).auth.state.status, 'signed-out')
  assert.equal(harness(signedIn, { publishableKey: jwt({ role: 'anon' }) }).auth.state.status, 'signed-out')
})

test('provider errors, oversized replies, bad token metadata, and aborted streams never leak credentials', async () => {
  const privateText = 'private-password-private-refresh-access-token'
  for (const response of [() => Response.json({ error: privateText }, { status: 401 }), () => new Response('x'.repeat(65537), { headers: { 'content-type': 'application/json' } }), () => Response.json(grant({ access_token: 'bad-private-token' })), () => { throw Error(privateText) }]) {
    const h = harness(response)
    await assert.rejects(h.auth.signIn('person@example.invalid', privateText), error => error.message === 'web_remote_auth_failed' && !String(error.stack).includes(privateText))
    assert.equal(h.calls.length, 1); assert.deepEqual(h.auth.state, { status: 'signed-out' })
  }
  const h = harness(() => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }), { headers: { 'content-type': 'application/json' } }))
  const login = h.auth.signIn('person@example.invalid', privateText)
  const rejected = assert.rejects(login, /^Error: web_remote_auth_failed$/)
  await new Promise(resolve => setTimeout(resolve, 0)); h.auth.dispose(); await rejected
})

test('logout clears a delayed OAuth save before returning and still attempts current revocation after an outage', async () => {
  const saved = deferred(), saving = deferred()
  let attempt = null
  const store = { async saveOAuthAttempt(value) { saving.resolve(); await saved.promise; attempt = value }, async takeOAuthAttempt() { const value = attempt; attempt = null; return value }, async forgetKeys() { attempt = null } }
  const h = harness(signedIn, { keyStore: store })
  const redirect = h.auth.beginGoogleRedirect(); await saving.promise
  const rejected = assert.rejects(redirect)
  const logout = assert.rejects(h.auth.signOut(), /^Error: web_remote_sign_out_unconfirmed$/)
  saved.resolve(); await logout; await rejected
  assert.equal(attempt, null)
  const failures = harness(call => { if (call.body?.action === 'sign-out-current') throw Error('private-provider-failure'); return signedIn(call) })
  await failures.auth.signIn('person@example.invalid', 'private-password')
  await assert.rejects(failures.auth.signOut(), /^Error: web_remote_sign_out_unconfirmed$/)
  assert.deepEqual(failures.calls.filter(call => call.body?.action).map(call => call.body.action), ['sign-out-current'])
  assert.equal(failures.forgotten, 1)
})

test('sign-out without a retained token reports unconfirmed revocation and clears keys even after dispose', async () => {
  for (const disposed of [false, true]) {
    const h = harness(signedIn)
    if (disposed) h.auth.dispose()
    await assert.rejects(h.auth.signOut(), /^Error: web_remote_sign_out_unconfirmed$/)
    assert.equal(h.forgotten, 1)
    assert.equal(h.calls.length, 0)
    assert.deepEqual(h.auth.state, { status: 'signed-out' })
  }
})

test('a stalled provider is aborted by the request deadline without retries', async () => {
  const h = harness(() => new Promise(() => {}))
  await assert.rejects(h.auth.signIn('person@example.invalid', 'private-password'), /^Error: web_remote_auth_failed$/)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].signal.aborted, true)
  assert.deepEqual(h.auth.state, { status: 'signed-out' })
})

test('native Chromium fetch reaches the existing REST endpoints without an illegal object receiver', async t => {
  const { chromium } = createRequire(import.meta.url)('playwright')
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage(), origin = 'https://auth-browser-fixture.invalid', requests = []
  const source = await readFile(new URL('../web-remote/auth.mjs', import.meta.url), 'utf8')
  await page.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'" }, body: '<!doctype html><html><title>Authentication boundary fixture</title></html>' })
    if (path === '/auth.mjs') return route.fulfill({ contentType: 'text/javascript', body: source })
    requests.push(path)
    if (path === '/auth/v1/token') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(grant()) })
    if (path === '/auth/v1/user') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: userId, factors: [] }) })
    return route.abort()
  })
  await page.goto(origin)
  const result = await page.evaluate(async ({ origin, time }) => {
    const { WebRemoteAccountAuth } = await import('/auth.mjs')
    const keyStore = { async takeOAuthAttempt() { return null }, async saveOAuthAttempt() {}, async forgetKeys() {} }
    // Deliberately use the real browser's default fetch; only HTTP and storage
    // boundaries are synthetic, so the WebIDL receiver check remains real.
    const auth = new WebRemoteAccountAuth({ accountOrigin: origin, viewerOrigin: origin, publishableKey: 'sb_publishable_fixture', keyStore, now: () => time })
    let error = null
    try { await auth.signIn('fixture@example.invalid', 'synthetic-password') } catch (failure) { error = failure.message }
    const state = auth.state
    auth.dispose()
    return { state, error }
  }, { origin, time: baseTime })
  assert.deepEqual(result, { state: { status: 'ready' }, error: null })
  assert.deepEqual(requests, ['/auth/v1/token', '/auth/v1/user'])
})
