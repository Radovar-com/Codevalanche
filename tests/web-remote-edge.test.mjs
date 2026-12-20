import test from 'node:test'
import assert from 'node:assert/strict'
const module=await import('../web-remote/server/edgeIdentityAction.mjs').catch(()=>({}))
const userId='11111111-1111-4111-8111-111111111111',sessionId='22222222-2222-4222-8222-222222222222'
const input=()=>({user:{id:userId,email_confirmed_at:'2026-01-01'},claims:{sub:userId,session_id:sessionId,exp:Date.now()/1000|0,aal:'aal2'},sessions:[{id:sessionId}],state:{blocked:false},token:'verified-access-token'})
const sdk=listFactors=>({auth:{admin:{mfa:{listFactors}}}})
const verifiedFactors=()=>({data:{factors:[{status:'verified'}]},error:null})
test('Edge addon rechecks assurance for the verified token and returns only remote identity fields',async()=>{
  assert.equal(typeof module.readWebRemoteEdgeIdentity,'function')
  const context=input();context.claims.exp+=3600
  const result=await module.readWebRemoteEdgeIdentity({...context,service:sdk(async input=>{assert.equal(input.userId,userId);return verifiedFactors()})})
  assert.equal(result.userId,userId)
  assert.equal(result.mfaRequired,true)
  assert.ok(!JSON.stringify(result).includes(context.token))
})
test('new MFA enrollment, revoked session, deletion, and provider outage all refuse web access',async()=>{
  for(const change of [{sessions:[]},{state:{blocked:true}},{state:{deletion_scheduled_for:'2026-11-01'}},{user:{id:userId,email_confirmed_at:null}}]){
    const context=input();context.claims.exp+=3600
    await assert.rejects(module.readWebRemoteEdgeIdentity({...context,...change,service:sdk(async()=>verifiedFactors())}))
  }
  const context=input();context.claims.exp+=3600
  for(const result of [{data:{factors:null}},{data:null,error:Error('outage')}])await assert.rejects(module.readWebRemoteEdgeIdentity({...context,service:sdk(async()=>result)}))
  await assert.rejects(module.readWebRemoteEdgeIdentity({...context,claims:{...context.claims,aal:'aal1'},service:sdk(async()=>verifiedFactors())}))
})
