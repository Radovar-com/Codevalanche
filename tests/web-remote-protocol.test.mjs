import test from 'node:test'
import assert from 'node:assert/strict'
import {createWebRemoteAuthority} from '../desktop/bridge/webRemoteAuthority.mjs'
import {createWebRemoteKeys,publicWebRemoteKeys,signWebRemoteRequest,verifyWebRemoteRequest,fingerprintWebRemoteKeys} from '../web-remote/keys.mjs'
import {WEB_REMOTE_PAIRING_DEVICE,createWebRemoteNonce,deriveWebRemotePairing,webRemoteCommitment,webRemoteMatchingCode} from '../web-remote/pairingCode.mjs'
const module = await import('../desktop/bridge/webRemoteProtocol.mjs').catch(() => ({}))
const accountSessionId='account-session'
const decode=response=>JSON.parse(Buffer.from(response.bodyBase64,'base64'))
async function setup({confirm=true}={}) {
  let verified=0
  const authority=createWebRemoteAuthority({readBuildGate:()=>true,readOwner:()=> 'owner',verifyAccount:async()=>{++verified;return {userId:'owner',sessionId:accountSessionId,expiresAt:Date.now()+60_000,mfaRequired:true,aal:'aal2'}}})
  authority.setEnabled(true)
  const calls=[]
  const protocol=module.createWebRemoteProtocol({authority,roomId:'room',url:'wss://relay.invalid/v1/companion-relay/room',dispatch:async route=>{calls.push(route);return {status:200,text:JSON.stringify({message:'agent reply'})}}})
  const invitation=await protocol.openPairing()
  const keys=await createWebRemoteKeys(),publicKeys=await publicWebRemoteKeys(keys),clientFingerprint=await fingerprintWebRemoteKeys(publicKeys)
  async function packet(deviceId,path,body,{sessionId=deviceId,token='account-token'}={}) {
    const requestId=crypto.randomUUID()
    const signed={sessionId,accountSessionId,requestId,method:body===null?'GET':'POST',path,body,timestamp:Date.now()}
    const signature=await signWebRemoteRequest(keys.signing.privateKey,signed)
    const payload=token===null?{signed,signature}:{token,signed,signature}
    return {requestId,method:'POST',path:'/web-remote',deviceHeaders:{'x-codevalanche-device-id':deviceId},bodyBase64:Buffer.from(JSON.stringify(payload)).toString('base64')}
  }
  const lane=async(path,body,options)=>{const p=await packet(WEB_REMOTE_PAIRING_DEVICE,path,body,{token:null,...options});return {packet:p,response:await protocol.handlePairing(p)}}
  const send=async(deviceId,path,body,options)=>{const p=await packet(deviceId,path,body,options);return {packet:p,response:await protocol.handle(p)}}
  const nonce=createWebRemoteNonce()
  const offer=await lane('/web-remote/pair',{keys:publicKeys,commitment:await webRemoteCommitment(clientFingerprint,nonce),browser:'Chrome',os:'Windows'})
  const offered=decode(offer.response)
  const revealed=await lane('/web-remote/reveal',{nonce})
  const pending=decode(revealed.response)
  if(confirm&&revealed.response.status===202)await lane('/web-remote/confirm',{pendingId:pending.requestId},{sessionId:pending.requestId,token:'account-token'})
  return {authority,protocol,invitation,keys,publicKeys,clientFingerprint,nonce,offer,offered,revealed,pending,calls,send,lane,packet,get verified(){return verified}}
}
test('web protocol exists without creating any listening socket', () => {
  assert.equal(typeof module.createWebRemoteProtocol,'function')
})
test('the PC shows a short code and only its pairing room carries the pairing steps', async () => {
  const f=await setup()
  assert.match(f.invitation.code,/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
  assert.equal(f.invitation.lane.url,`wss://relay.invalid/v1/companion-relay/${f.invitation.lane.roomId}`)
  assert.equal(f.protocol.pairingRoom(),f.invitation.lane.roomId)
  const lane=await deriveWebRemotePairing(f.invitation.code.toLowerCase().replace('-',' '),'owner')
  assert.deepEqual(f.protocol.pairingDescriptors(),[lane.device],'the code alone gives the browser the room and its key')
  assert.equal(f.offer.response.status,200)
  assert.equal(f.revealed.response.status,202)
  assert.equal(f.pending.state,'matching')
  const web=await f.send(f.pending.requestId,'/web-remote/poll',{pendingId:f.pending.requestId})
  assert.equal(web.response.status,401,'pairing steps are refused in the web room')
})
test('both sides derive the matching code; the PC signs it with the key the code pins', async () => {
  const f=await setup()
  const desktopFingerprint=await fingerprintWebRemoteKeys(f.offered.desktopKeys)
  const expected=await webRemoteMatchingCode({pairRoomId:f.invitation.lane.roomId,roomId:'room',desktopFingerprint,clientFingerprint:f.clientFingerprint,desktopNonce:f.offered.desktopNonce,browserNonce:f.nonce})
  assert.equal(f.pending.code,expected)
  assert.equal(await verifyWebRemoteRequest(f.offered.desktopKeys,f.pending.attestation,f.pending.desktopSignature),true)
  assert.equal(f.pending.attestation.body.clientFingerprint,f.clientFingerprint)
  assert.equal(f.pending.attestation.body.code,f.pending.code)
  assert.equal(f.pending.attestation.body.url,'wss://relay.invalid/v1/companion-relay/room')
  const changed={...f.pending.attestation,body:{...f.pending.attestation.body,clientFingerprint:'f'.repeat(64)}}
  assert.equal(await verifyWebRemoteRequest(f.offered.desktopKeys,changed,f.pending.desktopSignature),false)
})
test('a wrong reveal closes the code; repeated bad steps close it too', async () => {
  const f=await setup({confirm:false})
  const other=await createWebRemoteKeys(),otherKeys=await publicWebRemoteKeys(other)
  const late=await f.lane('/web-remote/pair',{keys:otherKeys,commitment:'a'.repeat(64),browser:'Chrome',os:'Windows'})
  assert.equal(late.response.status,400,'the code was consumed by the first browser')
  const g=await (async()=>{
    const authority=createWebRemoteAuthority({readBuildGate:()=>true,readOwner:()=> 'owner',verifyAccount:async()=>assert.fail('no account call before confirm')})
    authority.setEnabled(true)
    const protocol=module.createWebRemoteProtocol({authority,roomId:'room',url:'wss://relay.invalid/v1/companion-relay/room',dispatch:async()=>assert.fail()})
    await protocol.openPairing()
    return {authority,protocol}
  })()
  const keys=await createWebRemoteKeys(),publicKeys=await publicWebRemoteKeys(keys)
  const step=async(path,body)=>{
    const requestId=crypto.randomUUID(),signed={sessionId:WEB_REMOTE_PAIRING_DEVICE,accountSessionId,requestId,method:'POST',path,body,timestamp:Date.now()}
    const signature=await signWebRemoteRequest(keys.signing.privateKey,signed)
    return g.protocol.handlePairing({requestId,method:'POST',path:'/web-remote',deviceHeaders:{'x-codevalanche-device-id':WEB_REMOTE_PAIRING_DEVICE},bodyBase64:Buffer.from(JSON.stringify({signed,signature})).toString('base64')})
  }
  assert.equal((await step('/web-remote/pair',{keys:publicKeys,commitment:'b'.repeat(64),browser:'Chrome',os:'Windows'})).status,200)
  assert.equal((await step('/web-remote/reveal',{nonce:'c'.repeat(64)})).status,400,'the nonce does not open the commitment')
  assert.equal(g.protocol.pairingRoom(),null)
  assert.deepEqual(g.authority.snapshot().matching,[])
})
test('pending browser has no access and the PC cannot approve before the browser confirms', async () => {
  const f=await setup({confirm:false})
  assert.equal(f.verified,0,'no account token was needed or sent so far')
  assert.equal(f.authority.snapshot().matching.length,1)
  assert.equal(f.authority.snapshot().pending.length,0)
  assert.throws(()=>f.authority.approve(f.pending.requestId,f.pending.code),/web_remote_not_pending/)
  const confirmed=await f.lane('/web-remote/confirm',{pendingId:f.pending.requestId},{sessionId:f.pending.requestId,token:'account-token'})
  assert.equal(confirmed.response.status,202)
  assert.equal(f.verified,1)
  assert.equal(f.authority.snapshot().pending.length,1)
  assert.equal(f.protocol.descriptors().length,0)
  const request=await f.send(f.pending.requestId,'/mirror/runs',null)
  assert.equal(request.response.status,401)
  assert.equal(f.calls.length,0)
})
test('local approval enables an ECDH credential; request proof and phone policy stay mandatory', async () => {
  const f=await setup()
  f.authority.approve(f.pending.requestId,f.pending.code)
  const descriptors=f.protocol.descriptors()
  assert.equal(descriptors.length,1)
  assert.equal(descriptors[0].deviceId,f.pending.requestId)
  assert.equal(descriptors[0].webCredentials.key.extractable,false)
  const status=decode((await f.lane('/web-remote/poll',{pendingId:f.pending.requestId},{sessionId:f.pending.requestId,token:'account-token'})).response)
  assert.equal(status.state,'approved')
  const read=await f.send(f.pending.requestId,'/mirror/runs',null)
  assert.equal(read.response.status,200)
  assert.equal(decode(read.response).message,'agent reply')
  assert.equal(f.calls[0].upstreamPath,'/api/codevalanche-desktop/agent/runs')
  const forbidden=await f.send(f.pending.requestId,'/companion/browser/dispatch',{operation:'files.delete'})
  assert.equal(forbidden.response.status,403)
  assert.equal(f.calls.length,1)
})
test('repackaged signed requests are not executed a second time', async () => {
  const f=await setup()
  f.authority.approve(f.pending.requestId,f.pending.code)
  const original=await f.send(f.pending.requestId,'/mirror/runs',null)
  assert.equal(original.response.status,200)
  const replay=await f.protocol.handle(original.packet)
  assert.equal(replay.status,409)
  assert.equal(f.calls.length,1)
})
test('revocation removes routing credentials and denies reconnect with old proof', async () => {
  const f=await setup()
  f.authority.approve(f.pending.requestId,f.pending.code)
  f.authority.revoke(f.pending.requestId)
  assert.ok(!f.protocol.descriptors().some(row=>row.deviceId===f.pending.requestId))
  const request=await f.send(f.pending.requestId,'/mirror/runs',null)
  assert.equal(request.response.status,401)
  assert.equal(f.calls.length,0)
})
test('browser sign-out ends only that browser and leaves Web remote on',async()=>{
  const f=await setup()
  f.authority.approve(f.pending.requestId,f.pending.code)
  const out=await f.send(f.pending.requestId,'/web-remote/logout',{})
  assert.equal(out.response.status,200)
  assert.ok(!f.protocol.descriptors().some(row=>row.deviceId===f.pending.requestId))
  const after=await f.send(f.pending.requestId,'/mirror/runs',null)
  assert.equal(after.response.status,401)
  await new Promise(resolve=>setTimeout(resolve,1_050))
  assert.deepEqual(f.authority.snapshot().browsers,[])
  assert.equal(f.authority.snapshot().enabled,true)
  assert.equal(f.calls.length,0)
})
test('approved browser cannot request permission bypass through a signed run start',async()=>{
  const f=await setup()
  f.authority.approve(f.pending.requestId,f.pending.code)
  for(const nativePermission of [{contractId:'claude-code',value:'bypassPermissions'},{contractId:'codex',value:':danger-full-access'}]){
    const result=await f.send(f.pending.requestId,'/companion/runs',{workspaceRoot:'C:/work/project',prompt:'review navigation',modelId:'model_a',nativePermission})
    assert.equal(result.response.status,403)
  }
  assert.equal(f.calls.length,0)
})
