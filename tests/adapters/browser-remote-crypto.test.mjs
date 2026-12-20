import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildSignaturePayload,signRequest,verifySignedRequest} from '../../desktop/bridge/pairing.mjs';
import {buildLanPairingEnvelope,deriveBridgeId} from '../../desktop/bridge/pairingEnvelope.mjs';
import {open as desktopOpen} from '../../desktop/bridge/relay/crypto.mjs';

const cryptoModule=await import('../../lib/browser-remote/browserRemoteCrypto.ts').catch(()=>null);
test('browser request HMAC authenticates exact Unicode body and unreformatted path at current bridge',async()=>{
 assert.ok(cryptoModule,'browser crypto feature must exist');
 const body=JSON.stringify({text:'🙂 line\n漢字',operationId:'studio.send'}),path='/companion/browser/dispatch?x=%2f&x=漢';
 const pairing={deviceId:'dev_browser',deviceSecret:'a'.repeat(64)};
 const headers=await cryptoModule.buildBrowserRemoteSignedHeaders(pairing,{method:'POST',path,body,timestamp:1000});
 assert.equal(headers['x-codevalanche-device-signature'],signRequest(pairing.deviceSecret,buildSignaturePayload({method:'POST',path,body,timestamp:1000})));
 const registry={devices:[{deviceId:pairing.deviceId,secret:pairing.deviceSecret}]};
 assert.equal(verifySignedRequest(registry,{method:'POST',path,body,headers},{now:()=>1000}).ok,true);
 assert.equal(verifySignedRequest(registry,{method:'POST',path,body:body+' ',headers},{now:()=>1000}).ok,false);
 assert.equal(verifySignedRequest(registry,{method:'POST',path:path.replace('%2f','%2F'),body,headers},{now:()=>1000}).ok,false);
});
test('malformed raw pairing never echoes credential bytes in its public error',()=>{
 assert.ok(cryptoModule,'browser crypto feature must exist');
 const secret='b'.repeat(64);
 assert.throws(()=>cryptoModule.parseBrowserRemotePairingEnvelope(secret),error=>error.message==='browser_remote_envelope_invalid'&&!error.message.includes(secret.slice(0,10)));
});
test('raw current desktop envelope rejects inconsistent identity, expired nonce and credential-bearing routing URLs',()=>{
 assert.ok(cryptoModule,'browser crypto feature must exist');
 const pin=Buffer.alloc(32,9).toString('base64'),base=JSON.parse(buildLanPairingEnvelope({code:'123456',nonce:'b'.repeat(64),endpoints:['https://pc.example'],expiresAt:2000,spkiSha256:pin}));
 base.relay={v:1,url:'wss://relay.example/v1/companion-relay/owned-room',roomId:'owned-room',epoch:7,pairDeviceId:'pair_real'};
 const parsed=cryptoModule.parseBrowserRemotePairingEnvelope(JSON.stringify(base),1000);
 assert.equal(parsed.bridgeId,deriveBridgeId(pin));assert.equal(parsed.relay.epoch,7);assert.equal(parsed.baseUrl,'https://pc.example');
 for(const changed of [{...base,bridgeId:'0000000000000000'},{...base,expiresAt:1000},{...base,nonce:null},{...base,endpoints:['https://pc.example?secret=bad']},{...base,relay:{...base.relay,url:base.relay.url+'?token=bad'}},{...base,relay:{...base.relay,url:base.relay.url+'#secret'}}])assert.throws(()=>cryptoModule.parseBrowserRemotePairingEnvelope(JSON.stringify(changed),1000));
});
test('browser framing consumes published vector and is accepted by current desktop crypto',async()=>{
 assert.ok(cryptoModule,'browser crypto feature must exist');
 const vector=JSON.parse(readFileSync(new URL('../../cloudflare/companion/crypto-vector-v1.json',import.meta.url),'utf8'));
 assert.equal((await cryptoModule.deriveCredentials(vector.descriptor)).routeToken,vector.routeToken);
 assert.deepEqual(await cryptoModule.open(vector.descriptor,vector.frame),vector.plaintext);
 const frame=await cryptoModule.seal(vector.descriptor,2,'phone_to_desktop','browser-frame',{text:'🙂'});
 assert.deepEqual(await desktopOpen(vector.descriptor,frame),{text:'🙂'});
 await assert.rejects(cryptoModule.open(vector.descriptor,{...frame,sequence:3}));
});
