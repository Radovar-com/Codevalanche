import test from 'node:test'
import assert from 'node:assert/strict'
const module = await import('../web-remote/account.mjs').catch(() => ({}))
const userId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const validated = () => ({ verifiedUserId:userId, verifiedClaims:{sub:userId,session_id:sessionId,exp:2000,aal:'aal2'}, activeSessionIds:[sessionId], assurance:{currentLevel:'aal2',nextLevel:'aal2'}, blocked:false, now:1_000_000 })
test('account boundary requires a server-side session and MFA verdict', () => {
  assert.equal(typeof module.buildWebRemoteAccountIdentity,'function')
  const identity = module.buildWebRemoteAccountIdentity(validated())
  assert.deepEqual(identity,{version:1,scope:'web-remote',userId,sessionId,aal:'aal2',mfaRequired:true,expiresAt:1_060_000})
})
test('revoked, blocked, mismatched, expired, unknown-MFA identities are refused', () => {
  for (const change of [{activeSessionIds:[]},{blocked:true},{verifiedUserId:sessionId},{verifiedClaims:{...validated().verifiedClaims,exp:999}},{assurance:null},{assurance:{currentLevel:'aal1',nextLevel:'aal2'}},{verifiedClaims:{...validated().verifiedClaims,aal:'aal1'}}]) {
    assert.throws(() => module.buildWebRemoteAccountIdentity({...validated(),...change}), /web_remote_account_required/)
  }
})
test('no-factor accounts use the same account without inventing an MFA system', () => {
  const identity = module.buildWebRemoteAccountIdentity({...validated(),assurance:{currentLevel:'aal1',nextLevel:'aal1'},verifiedClaims:{...validated().verifiedClaims,aal:'aal1'}})
  assert.equal(identity.mfaRequired,false)
  assert.equal(identity.aal,'aal1')
})
test('desktop checks the configured existing Edge Function, not browser claims', async () => {
  let request
  const verify = module.createWebRemoteAccountVerifier({endpoint:'https://account.invalid/functions/v1/codevalanche-account',publishableKey:'public-anon-key',now:()=>1_000_000,fetchImplementation:async (url, options) => {
    request={url,options}
    return Response.json(module.buildWebRemoteAccountIdentity(validated()))
  }})
  assert.equal((await verify('real-access-token')).userId,userId)
  assert.equal(request.options.redirect,'error')
  assert.equal(request.options.credentials,'omit')
  assert.equal(request.options.headers.Authorization,'Bearer real-access-token')
  assert.deepEqual(JSON.parse(request.options.body),{action:'get-web-remote-identity'})
})
test('unconfigured endpoint, redirects, old get-account replies and errors grant nothing', async () => {
  assert.throws(() => module.createWebRemoteAccountVerifier({endpoint:'http://evil.invalid/identity',publishableKey:'public'}), /web_remote_account_configuration/)
  for (const response of [Response.json({userId,sessionId}),Response.json({error:'revoked'},{status:401}),Response.json({...module.buildWebRemoteAccountIdentity(validated()),extra:true}),new Response('x'.repeat(17000))]) {
    const verify = module.createWebRemoteAccountVerifier({endpoint:'https://account.invalid/functions/v1/codevalanche-account',publishableKey:'public',now:()=>1_000_000,fetchImplementation:async()=>response})
    await assert.rejects(verify('token'), /web_remote_account_required/)
  }
})
test('only server-attested MFA, bounded expiry, and canonical UUIDs cross the boundary', async () => {
  const valid = () => module.buildWebRemoteAccountIdentity(validated())
  for (const invalid of [{...valid(),mfaRequired:'false'},{...valid(),aal:'aal1'},{...valid(),userId:'spoofed'},{...valid(),expiresAt:1_000_000},{...valid(),expiresAt:2_000_000},{...valid(),scope:'account'}]) {
    const verify = module.createWebRemoteAccountVerifier({endpoint:'https://account.invalid/functions/v1/codevalanche-account',publishableKey:'public',now:()=>1_000_000,fetchImplementation:async()=>Response.json(invalid)})
    await assert.rejects(verify('token'),/web_remote_account_required/)
  }
})
test('temporary account throttles and network failures deny the request without declaring owner revocation', async () => {
  for(const fetchImplementation of [async()=>Response.json({error:'limited'},{status:429}),async()=>Response.json({error:'offline'},{status:503}),async()=>{throw Error('network_unavailable')},
    async()=>new Response(new ReadableStream({start(controller){controller.error(Error('network_body_cut'))}}),{headers:{'Content-Type':'application/json'}})]){
    const verify=module.createWebRemoteAccountVerifier({endpoint:'https://account.invalid/functions/v1/codevalanche-account',publishableKey:'public',fetchImplementation})
    await assert.rejects(verify('token'),/web_remote_account_unavailable/)
  }
})
