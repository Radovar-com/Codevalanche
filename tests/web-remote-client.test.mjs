import test from 'node:test'
import assert from 'node:assert/strict'
import { webRemoteRelayFixture, until, turn } from './_helpers/webRemoteRelayFixture.mjs'
const module = await import('../web-remote/client.mjs').catch(() => ({}))
async function matching(t, options) {
  const fixture = await webRemoteRelayFixture(t, options)
  const client = new module.WebRemoteClient({ auth: fixture.auth, keyStore: fixture.keyStore, config: fixture.config, WebSocketImpl: fixture.Socket })
  t.after(() => client.dispose())
  const invitation = await fixture.service.openPairing()
  await client.pair(invitation.code.toLowerCase())
  return Object.assign(fixture, { client, invitation })
}
async function paired(t) {
  const fixture = await matching(t)
  const { client, service } = fixture
  assert.equal(client.state.status, 'matching')
  const shown = service.snapshot().matching[0]
  assert.equal(client.state.matchingCode, shown.code, 'the browser computes the same code the PC shows')
  assert.equal(service.snapshot().pending.length, 0, 'the PC cannot approve before the browser user confirms the codes')
  await client.confirmPairing()
  assert.equal(client.state.status, 'waiting')
  const pending = service.snapshot().pending[0]
  assert.equal(pending.code, shown.code)
  await service.approve(pending.requestId, pending.code)
  await until(() => client.state.status === 'connected')
  return Object.assign(fixture, { pending })
}
test('web client is inert until an explicit account-authenticated pairing', () => {
  assert.equal(typeof module.WebRemoteClient, 'function')
})
test('a malformed code opens no socket and a wrong code reaches no PC', async t => {
  const f = await webRemoteRelayFixture(t)
  let opened = 0
  class Socket extends f.Socket { constructor(url) { ++opened; super(url) } }
  const client = new module.WebRemoteClient({ auth: f.auth, keyStore: f.keyStore, config: f.config, WebSocketImpl: Socket })
  t.after(() => client.dispose())
  const invitation = await f.service.openPairing()
  for (const invalid of ['', 'ABCD', 'ABCD-EFG!', 'U'.repeat(8), invitation.code + 'X']) await assert.rejects(client.pair(invalid), /web_remote_code_invalid/)
  assert.equal(opened, 0)
  const wrong = invitation.code.replace(/^./, first => first === 'A' ? 'B' : 'A')
  await assert.rejects(client.pair(wrong), /web_remote_code_invalid/)
  assert.deepEqual(client.state, { status: 'error', error: 'web_remote_code_invalid' })
  assert.equal(f.service.snapshot().matching.length, 0)
  assert.ok(!f.wire.join('\n').includes('Private account token never visible to relay'))
})
test('a changed matching code fails the PC signature and the local computation', async t => {
  for (const field of ['code', 'attestation']) {
    const f = await webRemoteRelayFixture(t, { transformResponse(packet) {
      if (packet.status !== 202) return packet
      const body = JSON.parse(Buffer.from(packet.bodyBase64, 'base64'))
      if (body.state !== 'matching') return packet
      const forged = body.code === '123456' ? '234567' : '123456'
      if (field === 'code') body.code = forged
      else { body.code = forged; body.attestation.body.code = forged }
      return { ...packet, bodyBase64: Buffer.from(JSON.stringify(body)).toString('base64') }
    } })
    const client = new module.WebRemoteClient({ auth: f.auth, keyStore: f.keyStore, config: f.config, WebSocketImpl: f.Socket })
    t.after(() => client.dispose())
    await assert.rejects(client.pair((await f.service.openPairing()).code), /web_remote_pairing_invalid/)
    assert.equal(client.state.status, 'error')
    assert.equal(client.state.matchingCode, undefined)
    assert.equal(f.service.snapshot().browsers.length, 0)
    assert.equal(f.writes.length, 0)
  }
})
test('no account token leaves the browser before its user confirms the codes', async t => {
  const f = await matching(t)
  assert.ok(!f.wire.join('\n').includes('Private account token never visible to relay'))
  assert.equal(f.service.snapshot().pending.length, 0)
  assert.equal(f.service.snapshot().matching.length, 1)
})
test('a code works once: a second browser with the same code is refused', async t => {
  const f = await matching(t)
  const second = new module.WebRemoteClient({ auth: f.auth, keyStore: f.keyStore, config: f.config, WebSocketImpl: f.Socket })
  t.after(() => second.dispose())
  await assert.rejects(second.pair(f.invitation.code))
  assert.equal(f.service.snapshot().matching.length, 1)
})
test('disposal wins over a pending identity-key load', async t => {
  const f = await webRemoteRelayFixture(t)
  let release, entered = false, opened = 0
  const store = { ...f.keyStore, loadOrCreate: () => { entered = true; return new Promise(resolve => { release = resolve }) } }
  class Socket extends f.Socket { constructor(url) { ++opened; super(url) } }
  const client = new module.WebRemoteClient({ auth: f.auth, keyStore: store, config: f.config, WebSocketImpl: Socket })
  const pairing = client.pair((await f.service.openPairing()).code)
  const rejected = assert.rejects(pairing)
  await until(() => entered)
  client.dispose()
  release(await f.keyStore.loadOrCreate())
  await rejected
  assert.equal(opened, 0)
  assert.equal(f.service.snapshot().matching.length, 0)
})
test('pair, PC approve, send, agent reply and revoke use the maintained encrypted relay', async t => {
  const f = await paired(t)
  const response = await f.client.request({ method: 'POST', path: '/companion/runs', body: { workspaceRoot: 'C:/work/project', prompt: 'Private user message from browser', modelId: 'model_a' } })
  assert.equal(response.status, 200)
  assert.equal(response.body.message, 'Private agent reply from the PC')
  assert.equal(f.writes.length, 1)
  for (const secret of ['Private user message from browser', 'Private agent reply from the PC', 'Private account token never visible to relay', f.invitation.code.replace('-', '')]) assert.ok(!f.wire.join('\n').includes(secret))
  f.service.revoke(f.pending.requestId)
  await turn()
  await assert.rejects(f.client.request({ method: 'GET', path: '/companion/options' }))
  assert.equal(f.writes.length, 1)
})
test('sign out ends this browser only and leaves Web remote on', async t => {
  const f = await paired(t)
  await f.client.logout()
  assert.equal(f.client.state.status, 'unpaired')
  await until(() => f.service.snapshot().browsers.length === 0)
  assert.equal(f.service.snapshot().enabled, true)
})
test('cancel during online verification reaches the desktop and prevents the write', async t => {
  const f = await paired(t)
  f.holdAuth()
  const controller = new AbortController()
  const response = f.client.request({ method: 'POST', path: '/companion/runs', body: { workspaceRoot: 'C:/work/project', prompt: 'message that was cancelled', modelId: 'model_a' }, signal: controller.signal })
  const rejected = assert.rejects(response)
  await until(() => f.authEntered)
  controller.abort()
  await until(() => f.cancelCount > 0)
  f.releaseAuth()
  await rejected
  await turn()
  assert.equal(f.writes.length, 0)
})
test('cancel pairing withdraws its PC request without granting access', async t => {
  for (const confirm of [false, true]) {
    const f = await matching(t)
    if (confirm) { await f.client.confirmPairing(); assert.equal(f.service.snapshot().pending.length, 1) }
    else assert.equal(f.service.snapshot().matching.length, 1)
    await f.client.cancelPairing()
    assert.equal(f.service.snapshot().pending.length, 0)
    assert.equal(f.service.snapshot().matching.length, 0)
    assert.equal(f.service.snapshot().browsers.length, 0)
  }
})
