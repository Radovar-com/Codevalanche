import test from 'node:test'
import assert from 'node:assert/strict'
const module = await import('../web-remote/keys.mjs').catch(() => ({}))
test('web remote creates nonextractable browser keys', async () => {
  assert.equal(typeof module.createWebRemoteKeys, 'function')
  const keys = await module.createWebRemoteKeys()
  for (const pair of [keys.signing, keys.exchange]) {
    assert.equal(pair.privateKey.extractable, false)
    await assert.rejects(crypto.subtle.exportKey('jwk', pair.privateKey))
    assert.equal(pair.publicKey.extractable, true)
  }
})
test('both endpoints derive the same relay AEAD and route credentials', async () => {
  const browser = await module.createWebRemoteKeys(), desktop = await module.createWebRemoteKeys()
  const context = {roomId:'room',deviceId:'browser',epoch:1,keyKind:'device'}
  const a = await module.deriveWebRemoteCredentials(browser.exchange, await module.publicWebRemoteKeys(desktop), context)
  const b = await module.deriveWebRemoteCredentials(desktop.exchange, await module.publicWebRemoteKeys(browser), context)
  assert.equal(a.key.extractable, false)
  assert.equal(a.routeToken, b.routeToken)
  const { seal, open } = await import('../cloudflare/companion/crypto.mjs')
  const frame = await seal({...context,webCredentials:a}, 1, 'phone_to_desktop', 'request', {message:'private agent reply'})
  assert.ok(!JSON.stringify(frame).includes('private agent reply'))
  assert.deepEqual(await open({...context,webCredentials:b},frame),{message:'private agent reply'})
  await assert.rejects(open({...context,webCredentials:b},{...frame,sequence:2}))
  const foreign = await module.deriveWebRemoteCredentials(desktop.exchange, await module.publicWebRemoteKeys(browser), {...context,epoch:2})
  assert.notEqual(foreign.routeToken, a.routeToken)
})
test('request proof binds body, account session, approval session and nonce', async () => {
  const keys = await module.createWebRemoteKeys()
  const publicKeys = await module.publicWebRemoteKeys(keys)
  const input = { sessionId:'paired-browser', accountSessionId:'account-session', requestId:'request', method:'POST', path:'/companion/runs', body:{message:'hello'}, timestamp:1234 }
  const proof = await module.signWebRemoteRequest(keys.signing.privateKey, input)
  assert.equal(await module.verifyWebRemoteRequest(publicKeys, input, proof), true)
  for (const changed of [{...input,path:'/elsewhere'},{...input,body:{message:'changed'}},{...input,sessionId:'different'},{...input,accountSessionId:'different'},{...input,requestId:'different'}]) {
    assert.equal(await module.verifyWebRemoteRequest(publicKeys, changed, proof),false)
  }
  assert.equal(await module.verifyWebRemoteRequest(publicKeys,input,'not-a-signature'), false)
})
test('public key fingerprints are stable and public exports contain no private bytes', async () => {
  const keys = await module.createWebRemoteKeys()
  const publicKeys = await module.publicWebRemoteKeys(keys)
  assert.match(await module.fingerprintWebRemoteKeys(publicKeys), /^[a-f0-9]{64}$/)
  assert.equal(await module.fingerprintWebRemoteKeys(publicKeys), await module.fingerprintWebRemoteKeys(await module.publicWebRemoteKeys(keys)))
  assert.ok(!JSON.stringify(publicKeys).includes('"d":'))
  await assert.rejects(module.fingerprintWebRemoteKeys({...publicKeys,signing:{...publicKeys.signing,d:'private'}}))
})
