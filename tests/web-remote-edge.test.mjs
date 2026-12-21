import test from 'node:test'
import assert from 'node:assert/strict'
import { createWebRemoteAccountVerifier } from '../web-remote/account.mjs'

const userId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const issuer = 'https://account.invalid/auth/v1'
const mint = aal => 'e30.' + Buffer.from(JSON.stringify({
  iss: issuer, sub: userId, session_id: sessionId, exp: 2000, aal,
})).toString('base64url') + '.fixture'

function fixture() {
  const calls = []
  const account = { factors: 0, status: 200 }
  const verify = createWebRemoteAccountVerifier({
    endpoint: 'https://account.invalid/functions/v1/codevalanche-account',
    publishableKey: 'public', now: () => 1_000_000,
    fetchImplementation: async (_url, init) => {
      const { action, requestId } = JSON.parse(init.body)
      calls.push({ action, requestId, bearer: init.headers.Authorization })
      if (account.status !== 200) return Response.json({ ok: false }, { status: account.status })
      return Response.json({ apiVersion: 2, requestId, ok: true, data: {
        userId, sessionId, policyVersion: 1, verifiedFactorCount: account.factors,
        credentialChangedAt: null, qualified: true, sessionActive: true, recoveryOnly: false,
      } })
    },
  })
  return { calls, account, verify }
}

test('every admission checks current factors for this bearer and returns only remote identity fields', async () => {
  const { calls, account, verify } = fixture()
  const password = mint('aal1')
  const secondFactor = mint('aal2')
  assert.equal((await verify(password)).mfaRequired, false)
  account.factors = 1
  await assert.rejects(verify(password), /web_remote_account_required/)
  assert.deepEqual(await verify(secondFactor), {
    version: 1, scope: 'web-remote', userId, sessionId, aal: 'aal2', mfaRequired: true, expiresAt: 1_060_000,
  })
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.action === 'remote.policy.evidence'))
  assert.equal(new Set(calls.map(call => call.requestId)).size, 3)
  assert.deepEqual(calls.map(call => call.bearer), [password, password, secondFactor].map(token => 'Bearer ' + token))
})

test('revocation, deletion, unconfirmed email, missing factors or outage never reuse a previous admission', async () => {
  const { calls, account, verify } = fixture()
  const token = mint('aal2')
  assert.equal((await verify(token)).userId, userId)
  for (const status of [401, 403, 429, 503]) {
    account.status = status
    await assert.rejects(verify(token), status < 429 ? /account_required/ : /account_unavailable/)
  }
  account.status = 200
  account.factors = null
  await assert.rejects(verify(token), /account_required/)
  assert.equal(calls.length, 6)
})
