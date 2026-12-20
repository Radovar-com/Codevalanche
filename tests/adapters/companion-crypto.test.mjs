import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {deriveCredentials, seal, open, fragment, Reassembler} from '../../cloudflare/companion/crypto.mjs';
const device = {roomId:'owner-room',deviceId:'dev_one',epoch:1,keyKind:'device',secret:'a'.repeat(64)};
test('AEAD binds routing metadata, purpose and ciphertext; relay credential is not a device secret',async()=>{
 const keys=await deriveCredentials(device), pair=await deriveCredentials({...device,keyKind:'pair'});
 assert.notEqual(keys.routeToken,device.secret); assert.notEqual(keys.routeToken,pair.routeToken);
 const frame=await seal(device,1,'phone_to_desktop','request-1',{hello:'secret'});
 assert.deepEqual(await open(device,frame),{hello:'secret'});
 await assert.rejects(open({...device,keyKind:'pair'},frame));
 for(const field of ['roomId','deviceId','requestId','direction'])await assert.rejects(open(device,{...frame,[field]:frame[field]+'x'}));
 await assert.rejects(open(device,{...frame,sequence:2}));
 await assert.rejects(open(device,{...frame,ciphertext:frame.ciphertext.slice(0,-2)+'AA'}));
 assert.ok(!JSON.stringify(frame).includes('secret'));
});
test('fragmentation preserves 80k Unicode and 14MiB attachment bytes across encryption',async()=>{
 const packet={requestId:'large-request',method:'POST',path:'/api/companion/send',deviceHeaders:{},bodyBase64:Buffer.from('🙂'.repeat(40000)+'x'.repeat(14*1024*1024)).toString('base64')};
 const parts=await fragment(packet), receiver=new Reassembler(); let result;
 assert.ok(parts.length>1);
 for(let i=0;i<parts.length;i++)result=await receiver.accept(await open(device,await seal(device,i+1,'phone_to_desktop',packet.requestId,parts[i])));
 assert.deepEqual(result,packet); assert.equal(receiver.bytes,0);
});
test('assembly rejects changed metadata, duplicate chunks, invalid digest and bounded memory',async()=>{
 const parts=await fragment({requestId:'a',bodyBase64:'a'.repeat(300000)});
 const r=new Reassembler(); await r.accept(parts[0]); await assert.rejects(r.accept(parts[0]));
 const fresh=new Reassembler(); await fresh.accept(parts[0]); await assert.rejects(fresh.accept({...parts[1],digest:'0'.repeat(64)}));
 const small=new Reassembler({maxBytes:16}); await assert.rejects(small.accept(parts[0]));
 const corrupt=new Reassembler(); let last; for(const p of parts)last={...p}; last.data='AA';
 for(const p of parts.slice(0,-1))await corrupt.accept(p); await assert.rejects(corrupt.accept(last));
});
test('published public AES/HKDF fixture decrypts and routing derivation stays byte-exact',async()=>{
 const vector=JSON.parse(readFileSync(new URL('../../cloudflare/companion/crypto-vector-v1.json',import.meta.url),'utf8'));
 const credentials=await deriveCredentials(vector.descriptor);assert.equal(credentials.routeToken,vector.routeToken);assert.equal(credentials.routeTokenHash,vector.routeTokenHash);assert.deepEqual(await open(vector.descriptor,vector.frame),vector.plaintext);
});
