import test from 'node:test'
import assert from 'node:assert/strict'
const module = await import('../webRemoteAuthority.mjs').catch(() => ({}))

test('web authority exists as a separate deny-by-default boundary', () => {
  assert.equal(typeof module.createWebRemoteAuthority, 'function')
})

const identity = () => ({ userId: 'owner', sessionId: 'account-session', aal: 'aal2', mfaRequired: true, expiresAt: 100_000_000 })
function setup(options = {}) {
  let clock = 1_000_000, gate = true, owner = 'owner'
  const authority = module.createWebRemoteAuthority({
    readBuildGate: () => gate,
    readOwner: () => owner,
    verifyAccount: async () => identity(),
    now: () => clock,
    ...options,
  })
  return { authority, advance: delta => clock += delta, closeGate: () => gate = false, changeOwner: () => owner = 'other' }
}
const pairingInput = invitation => ({ invitation: invitation.nonce, keyFingerprint: 'a'.repeat(64), browserKeyFingerprint: 'b'.repeat(64), browser: 'Chrome', os: 'Windows', code: '482917' })
const confirm = (authority, pending) => authority.confirmPairing(pending.requestId, 'account-token', 'account-session')
async function pair(fixture = setup()) {
  fixture.authority.setEnabled(true)
  const invitation = fixture.authority.openPairing()
  const pending = fixture.authority.requestPairing(pairingInput(invitation))
  await confirm(fixture.authority, pending)
  fixture.authority.approve(pending.requestId, pending.code)
  return { ...fixture, pending }
}
const read = (authority, pending, dispatch = async () => 'reply') => authority.execute({ sessionId: pending.requestId, token: 'account-token', method: 'GET', path: '/mirror/runs', body: undefined }, dispatch)

test('a newly approved pairing replaces the same browser identity with one Settings row', async () => {
  const { authority, pending } = await pair()
  const next = authority.requestPairing(pairingInput(authority.openPairing()))
  await confirm(authority, next)
  assert.equal(authority.snapshot().browsers.length, 1, 'pending cannot withdraw an existing approval')
  authority.approve(next.requestId, next.code)
  assert.equal(authority.snapshot().browsers.length, 1)
  assert.equal(authority.snapshot().browsers[0].requestId, next.requestId)
  await assert.rejects(read(authority, pending), /web_remote_not_approved/)
})
test('temporary account unavailability refuses dispatch while retaining PC approval',async()=>{
  let unavailable=false,calls=0
  const fixture=await pair(setup({verifyAccount:async()=>{if(unavailable)throw Error('web_remote_account_unavailable');return identity()}}))
  unavailable=true
  await assert.rejects(read(fixture.authority,fixture.pending,async()=>{++calls}),/web_remote_account_unavailable/)
  assert.equal(calls,0)
  assert.equal(fixture.authority.snapshot().browsers.length,1)
  unavailable=false
  await read(fixture.authority,fixture.pending,async()=>{++calls})
  assert.equal(calls,1)
})

test('owner choice starts off; a public build cannot enable it', async () => {
  const { authority } = setup()
  assert.equal(authority.snapshot().enabled, false)
  assert.throws(() => authority.openPairing(), /web_remote_off/)
  const publicBuild = setup({ readBuildGate: () => false }).authority
  assert.throws(() => publicBuild.setEnabled(true), /web_remote_build_disabled/)
  assert.throws(() => publicBuild.requestPairing(pairingInput({nonce:'a'.repeat(64)})), /web_remote_off/)
})
test('pending browser has no access; browser confirmation, matching code and local approval are required', async () => {
  let verified = 0
  const { authority } = setup({ verifyAccount: async () => { ++verified; return identity() } })
  authority.setEnabled(true)
  const pending = authority.requestPairing(pairingInput(authority.openPairing()))
  assert.equal(pending.code, '482917')
  assert.equal(verified, 0, 'no account check before the browser user confirmed the codes')
  assert.deepEqual(authority.snapshot().pending, [])
  assert.equal(authority.snapshot().matching[0].code, '482917')
  assert.throws(() => authority.approve(pending.requestId, pending.code), /web_remote_not_pending/)
  await assert.rejects(authority.pairingStatus(pending.requestId, 'account-token'), /web_remote_not_approved/)
  await assert.rejects(authority.confirmPairing(pending.requestId, 'account-token', 'another-session'), /web_remote_account_changed/)
  await confirm(authority, pending)
  await assert.rejects(confirm(authority, pending), /web_remote_not_pending/)
  assert.equal(authority.snapshot().pending.length, 1)
  let calls = 0
  await assert.rejects(read(authority, pending, async () => ++calls), /web_remote_not_approved/)
  assert.throws(() => authority.approve(pending.requestId, 'wrong'), /web_remote_code_mismatch/)
  authority.approve(pending.requestId, pending.code)
  assert.equal(await read(authority, pending), 'reply')
  assert.equal(calls, 0)
})
test('deny, revoke, off and logout invalidate existing grants', async () => {
  for (const action of ['deny', 'revoke', 'off', 'logout']) {
    const { authority, pending } = await pair()
    if (action === 'off') authority.setEnabled(false)
    else if (action === 'logout') authority.revokeAll()
    else authority[action](pending.requestId)
    await assert.rejects(read(authority, pending), /web_remote_(?:off|not_approved)/)
    assert.throws(() => authority.approve(pending.requestId, pending.code), /web_remote_(?:off|not_pending)/)
  }
})
test('signing all browsers out keeps Web remote on and closes the open code', async () => {
  const { authority, pending } = await pair()
  const invitation = authority.openPairing()
  authority.revokeAll()
  assert.equal(authority.snapshot().enabled, true)
  assert.deepEqual(authority.snapshot().browsers, [])
  await assert.rejects(read(authority, pending), /web_remote_not_approved/)
  assert.throws(() => authority.requestPairing(pairingInput(invitation)), /web_remote_invitation_invalid/)
  const next = authority.requestPairing(pairingInput(authority.openPairing()))
  assert.match(next.code, /^\d{6}$/)
})
test('a new code withdraws requests the PC never approved, not approved browsers', async () => {
  const { authority, pending } = await pair()
  const waiting = authority.requestPairing(pairingInput(authority.openPairing()))
  authority.openPairing()
  assert.deepEqual(authority.snapshot().matching, [])
  await assert.rejects(confirm(authority, waiting), /web_remote_not_pending/)
  assert.equal(authority.snapshot().browsers[0].requestId, pending.requestId)
})
test('off then on cannot resurrect an approved browser', async () => {
  const { authority, pending } = await pair()
  authority.setEnabled(false)
  authority.setEnabled(true)
  await assert.rejects(read(authority, pending), /web_remote_not_approved/)
})
test('build gate and owner account changes invalidate grants', async () => {
  for (const action of ['closeGate', 'changeOwner']) {
    const fixture = await pair()
    fixture[action]()
    await assert.rejects(read(fixture.authority, fixture.pending), /web_remote_(?:off|owner_changed)/)
    assert.equal(fixture.authority.snapshot().browsers.length, 0)
  }
})
test('idle expiry is enforced at the exact boundary and polling does not refresh it', async () => {
  const fixture = await pair()
  fixture.advance(15 * 60_000 - 1)
  assert.equal(await read(fixture.authority, fixture.pending), 'reply')
  fixture.advance(1)
  await assert.rejects(read(fixture.authority, fixture.pending), /web_remote_session_expired/)
})
test('absolute lifetime cannot be renewed by activity', async () => {
  const fixture = await pair()
  for (let i = 0; i < 48; i++) {
    fixture.authority.activity(fixture.pending.requestId)
    fixture.advance(10 * 60_000)
  }
  await assert.rejects(read(fixture.authority, fixture.pending), /web_remote_session_expired/)
})
test('pairing expires and a consumed invitation cannot be reused', async () => {
  const fixture = setup()
  fixture.authority.setEnabled(true)
  const invitation = fixture.authority.openPairing()
  const pending = fixture.authority.requestPairing(pairingInput(invitation))
  assert.throws(() => fixture.authority.requestPairing(pairingInput(invitation)), /web_remote_invitation_invalid/)
  await confirm(fixture.authority, pending)
  fixture.advance(120_000)
  assert.throws(() => fixture.authority.approve(pending.requestId, pending.code), /web_remote_pairing_expired/)
})
test('unverified, wrong account, stale, or MFA-insufficient identities fail closed', async () => {
  for (const invalid of [null, {}, {...identity(),userId:'other'}, {...identity(),expiresAt:999_999}, {...identity(),aal:'aal1'}, {...identity(),mfaRequired:undefined}]) {
    const { authority } = setup({verifyAccount: async () => invalid})
    authority.setEnabled(true)
    await assert.rejects(confirm(authority, authority.requestPairing(pairingInput(authority.openPairing()))), /web_remote_account_required/)
  }
})
test('revocation is checked after auth await, before any upstream call', async () => {
  let release, block = false
  const fixture = await pair(setup({verifyAccount: () => block ? new Promise(resolve => { release = () => resolve(identity()) }) : Promise.resolve(identity())}))
  block = true
  let calls = 0
  const pending = read(fixture.authority, fixture.pending, async () => ++calls)
  await Promise.resolve()
  fixture.authority.revoke(fixture.pending.requestId)
  release()
  await assert.rejects(pending, /web_remote_not_approved/)
  assert.equal(calls, 0)
})
test('in-flight reads are aborted and never publish after revoke', async () => {
  let complete, signal
  const { authority, pending } = await pair()
  const reply = read(authority, pending, async input => {
    signal = input.signal
    return new Promise(resolve => { complete = resolve })
  })
  while (!complete) await new Promise(resolve => setImmediate(resolve))
  authority.revoke(pending.requestId)
  assert.equal(signal.aborted, true)
  complete('sensitive reply')
  await assert.rejects(reply, /web_remote_not_approved/)
})
test('account session binding is revalidated on every request', async () => {
  let session = 'account-session'
  const { authority, pending } = await pair(setup({verifyAccount: async () => ({...identity(),sessionId:session})}))
  session = 'replaced'
  await assert.rejects(read(authority, pending), /web_remote_account_changed/)
})
test('pairing spam is locked out globally, including new invitations', async () => {
  const { authority } = setup()
  authority.setEnabled(true)
  for (let i = 0; i < 5; i++) assert.throws(() => authority.requestPairing(pairingInput({nonce:'bad'})), /web_remote_invitation_invalid/)
  assert.throws(() => authority.requestPairing(pairingInput(authority.openPairing())), /web_remote_rate_limited/)
})
test('requests from several open browsers do not use up the sign-in limit', async () => {
  const { authority } = setup()
  authority.setEnabled(true)
  const browsers = []
  for (const key of ['1', '2', '3', '4', '5']) {
    const pending = authority.requestPairing({ ...pairingInput(authority.openPairing()), browserKeyFingerprint: key.repeat(64) })
    await confirm(authority, pending)
    authority.approve(pending.requestId, pending.code)
    browsers.push(pending)
  }
  for (let round = 0; round < 20; ++round) for (const pending of browsers) assert.equal(await read(authority, pending), 'reply')
  assert.equal(authority.snapshot().browsers.length, 5)
})
test('messages are bounded and cannot exceed phone routes or approve high-risk actions', async () => {
  const { authority, pending } = await pair()
  for (const path of ['/companion/browser/dispatch','/api/arbitrary','//evil.invalid/runs','/mirror/../mirror/runs']) {
    await assert.rejects(authority.execute({sessionId:pending.requestId,token:'token',method:'GET',path}, async () => assert.fail('must refuse')), /web_remote_route_refused/)
  }
  await assert.rejects(authority.execute({sessionId:pending.requestId,token:'token',method:'POST',path:'/companion/runs/run_123/approvals/allow_once',body:{}}, async () => assert.fail()), /web_remote_route_refused/)
  for (let i = 0; i < 55; i++) await read(authority, pending)
  await assert.rejects(read(authority, pending), /web_remote_rate_limited/)
})
test('clock regression revokes authority rather than extending lifetime', async () => {
  const fixture = await pair()
  fixture.advance(-1)
  await assert.rejects(read(fixture.authority, fixture.pending), /web_remote_clock_invalid/)
})
test('public snapshots contain no credentials, fingerprints or account identifiers', async () => {
  const { authority } = await pair()
  const text = JSON.stringify(authority.snapshot())
  for (const secret of ['account-token','account-session','owner','a'.repeat(64),'b'.repeat(64),'nonce']) assert.ok(!text.includes(secret))
  assert.equal(authority.snapshot().browsers[0].browser, 'Chrome')
})
test('a browser cannot select native permission bypass when starting a new run',()=>{
  for(const nativePermission of [{contractId:'claude-code',value:'bypassPermissions'},{contractId:'codex',value:':danger-full-access'}]){
    assert.throws(()=>module.resolveWebRemoteRoute('POST','/companion/runs',{workspaceRoot:'C:/work/project',prompt:'review navigation',modelId:'model_a',nativePermission}),/web_remote_route_refused/)
  }
})
test('relay cancellation during account verification prevents upstream dispatch',async()=>{
  let blocked=false,release
  const fixture=await pair(setup({verifyAccount:()=>blocked?new Promise(resolve=>{release=()=>resolve(identity())}):Promise.resolve(identity())}))
  blocked=true
  const controller=new AbortController()
  let calls=0
  const pending=fixture.authority.execute({sessionId:fixture.pending.requestId,token:'token',method:'GET',path:'/mirror/runs',signal:controller.signal},async()=>++calls)
  await Promise.resolve()
  controller.abort()
  release()
  await assert.rejects(pending,/web_remote_(request_cancelled|account_required)/)
  assert.equal(calls,0)
})
test('detached upstream continuation stays bound to revoke after the 202 reply',async()=>{
  const {authority,pending}=await pair()
  let complete,signal
  const completion=new Promise(resolve=>{complete=resolve})
  try{
    const reply=await read(authority,pending,async input=>{signal=input.signal;return {status:202,text:'{}',completion}})
    assert.equal(reply.status,202)
    authority.revoke(pending.requestId)
    assert.equal(signal.aborted,true)
  }finally{complete()}
})
