// Endpoint-only WebCrypto. This module is never imported by the relay Worker.
const encoder=new TextEncoder(), decoder=new TextDecoder('utf-8',{fatal:true});
export const MAX_PACKET_BYTES=24*1024*1024, CHUNK_BYTES=192*1024;
export const id=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
export const b64=bytes=>{let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');};
export function unb64(value){
 if(typeof value!=='string'||!/^[A-Za-z0-9_-]*$/.test(value)||value.length%4===1)throw Error('invalid_base64');
 const bytes=Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
 if(b64(bytes)!==value)throw Error('invalid_base64');return bytes;
}
export function validateCryptoProvider(provider){if(!provider||typeof provider.randomUUID!=='function'||typeof provider.getRandomValues!=='function'||['digest','importKey','deriveBits','deriveKey','encrypt','decrypt'].some(name=>typeof provider.subtle?.[name]!=='function'))throw Error('relay_crypto_provider_required');return provider;}
export async function hash(bytes,cryptoProvider=globalThis.crypto){return Array.from(new Uint8Array(await cryptoProvider.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');}
export async function tokenHash(token,cryptoProvider=globalThis.crypto){return hash(encoder.encode(token),cryptoProvider);}
function webCredentials(d){const c=d.webCredentials;return d.keyKind==='device'&&d.secret===undefined&&c?.key?.type==='secret'&&c.key.extractable===false&&c.key.algorithm.name==='AES-GCM'&&c.key.algorithm.length===256&&c.key.usages.includes('encrypt')&&c.key.usages.includes('decrypt')&&typeof c.routeToken==='string'&&/^[A-Za-z0-9_-]{43}$/.test(c.routeToken)&&/^[a-f0-9]{64}$/.test(c.routeTokenHash);}
function descriptor(d){if(!id(d.roomId)||!id(d.deviceId)||!Number.isSafeInteger(d.epoch)||d.epoch<1||!['pair','device'].includes(d.keyKind)||!(d.webCredentials===undefined?/^[a-f0-9]{64}$/.test(d.secret):webCredentials(d)))throw Error('invalid_key_descriptor');}
export async function deriveCredentials(d,cryptoProvider=globalThis.crypto){
 descriptor(d);
 if(d.webCredentials){if(await tokenHash(d.webCredentials.routeToken,cryptoProvider)!==d.webCredentials.routeTokenHash)throw Error('invalid_key_descriptor');return {...d.webCredentials};}
 // Existing bridge HMAC uses the hex string as ASCII, so use that same secret
 // representation; distinct HKDF purposes separate pairing, AEAD and routing.
 const material=await cryptoProvider.subtle.importKey('raw',encoder.encode(d.secret),'HKDF',false,['deriveBits','deriveKey']);
 const context=JSON.stringify([d.roomId,d.deviceId,d.epoch,d.keyKind]);
 const params=purpose=>({name:'HKDF',hash:'SHA-256',salt:encoder.encode(d.roomId),info:encoder.encode(`Codevalanche companion ${purpose} v1 ${context}`)});
 const key=await cryptoProvider.subtle.deriveKey(params('encryption'),material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 const routeToken=b64(new Uint8Array(await cryptoProvider.subtle.deriveBits(params('routing'),material,256)));
 return {key,routeToken,routeTokenHash:await tokenHash(routeToken,cryptoProvider)};
}
export function aad(f){return encoder.encode(JSON.stringify(['Codevalanche companion opaque relay v1',f.roomId,f.deviceId,f.epoch,f.direction,f.sequence,f.frameId,f.requestId]));}
export async function seal(d,sequence,direction,requestId,payload,cryptoProvider=globalThis.crypto){
 descriptor(d);if(!Number.isSafeInteger(sequence)||sequence<1||!['phone_to_desktop','desktop_to_phone'].includes(direction)||!id(requestId))throw Error('invalid_frame');
 const frame={type:'opaque',v:1,roomId:d.roomId,deviceId:d.deviceId,epoch:d.epoch,direction,sequence,frameId:cryptoProvider.randomUUID(),requestId,nonce:b64(cryptoProvider.getRandomValues(new Uint8Array(12)))};
 const {key}=await deriveCredentials(d,cryptoProvider), data=encoder.encode(JSON.stringify(payload));
 if(data.length>300*1024)throw Error('frame_too_large');
 frame.ciphertext=b64(new Uint8Array(await cryptoProvider.subtle.encrypt({name:'AES-GCM',iv:unb64(frame.nonce),additionalData:aad(frame),tagLength:128},key,data)));
 return frame;
}
export async function open(d,f,cryptoProvider=globalThis.crypto){
 descriptor(d);if(f.roomId!==d.roomId||f.deviceId!==d.deviceId||f.epoch!==d.epoch)throw Error('frame_context_mismatch');
 if(f.type!=='opaque'||f.v!==1||!Number.isSafeInteger(f.sequence)||f.sequence<1||!id(f.requestId)||!['phone_to_desktop','desktop_to_phone'].includes(f.direction)||unb64(f.nonce).length!==12||typeof f.ciphertext!=='string'||f.ciphertext.length>410*1024)throw Error('invalid_frame');
 const {key}=await deriveCredentials(d,cryptoProvider);
 return JSON.parse(decoder.decode(await cryptoProvider.subtle.decrypt({name:'AES-GCM',iv:unb64(f.nonce),additionalData:aad(f),tagLength:128},key,unb64(f.ciphertext))));
}
export async function fragment(packet,cryptoProvider=globalThis.crypto){
 const bytes=encoder.encode(JSON.stringify(packet));if(bytes.length>MAX_PACKET_BYTES)throw Error('packet_too_large');
 const digest=await hash(bytes,cryptoProvider), messageId=cryptoProvider.randomUUID(),count=Math.ceil(bytes.length/CHUNK_BYTES);
 return Array.from({length:count},(_,index)=>({kind:'fragment',messageId,index,count,totalBytes:bytes.length,digest,data:b64(bytes.subarray(index*CHUNK_BYTES,(index+1)*CHUNK_BYTES))}));
}
export class Reassembler{
 #items=new Map();#bytes=0;#max;#now;#crypto;
 constructor({maxBytes=64*1024*1024,now=Date.now,cryptoProvider=globalThis.crypto}={}){this.#max=maxBytes;this.#now=now;this.#crypto=cryptoProvider;}
 get bytes(){return this.#bytes;}
 clear(){this.#items.clear();this.#bytes=0;}
 #drop(key){const item=this.#items.get(key);if(item){this.#bytes-=item.bytes;this.#items.delete(key);}}
 async accept(p,scope=''){
  for(const [key,item]of this.#items)if(item.expires<=this.#now())this.#drop(key);
  if(p?.kind!=='fragment'||!id(p.messageId)||!Number.isSafeInteger(p.index)||!Number.isSafeInteger(p.count)||p.count<1||p.count>128||p.index<0||p.index>=p.count||!Number.isSafeInteger(p.totalBytes)||p.totalBytes<1||p.totalBytes>MAX_PACKET_BYTES||p.count!==Math.ceil(p.totalBytes/CHUNK_BYTES)||!/^[a-f0-9]{64}$/.test(p.digest))throw Error('invalid_fragment');
  const data=unb64(p.data),expected=p.index===p.count-1?p.totalBytes-CHUNK_BYTES*(p.count-1):CHUNK_BYTES;
  if(data.length!==expected)throw Error('invalid_fragment_size');
  const key=JSON.stringify([scope,p.messageId]);let item=this.#items.get(key);
  if(!item){if(this.#items.size>=32)throw Error('assembly_capacity');item={count:p.count,total:p.totalBytes,digest:p.digest,parts:new Map(),bytes:0,expires:this.#now()+60000};this.#items.set(key,item);}
  if(item.count!==p.count||item.total!==p.totalBytes||item.digest!==p.digest||item.parts.has(p.index)){this.#drop(key);throw Error('fragment_conflict');}
  if(this.#bytes+data.length>this.#max){this.#drop(key);throw Error('assembly_capacity');}
  item.parts.set(p.index,data);item.bytes+=data.length;this.#bytes+=data.length;
  if(item.parts.size!==item.count)return null;
  this.#drop(key);const joined=new Uint8Array(item.total);let offset=0;
  for(let i=0;i<item.count;i++){const part=item.parts.get(i);joined.set(part,offset);offset+=part.length;}
  if(await hash(joined,this.#crypto)!==item.digest)throw Error('fragment_digest');
  return JSON.parse(decoder.decode(joined));
 }
}
