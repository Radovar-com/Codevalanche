// Per-pairing relay room identity. Pure WebCrypto, no Worker/Node imports, so
// the Worker, the desktop owner tooling and any client can share it unchanged.
//
// A derived room id is base64url(SHA-256(UTF8(label + hostToken))) without
// padding: 43 characters, 256 bits. The host token is the desktop's own random
// 32-byte pairing credential, so the room id is unguessable, different for every
// desktop pairing, and self-certifying: the relay admits a desktop into a derived
// room only when its token hashes to that exact room id. No relay-side secret or
// per-room configuration is needed, and the id fits the unchanged v1 wire format
// (`/v1/companion-relay/<roomId>`, roomId [A-Za-z0-9_-]{1,128}, HKDF salt), so
// already installed clients keep working with either kind of room.
export const COMPANION_RELAY_ROOM_LABEL='Codevalanche companion relay room v2 ';
const B64='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function base64url(bytes){let out='';for(let i=0;i<bytes.length;i+=3){const n=(bytes[i]<<16)|((bytes[i+1]??0)<<8)|(bytes[i+2]??0);out+=B64[n>>18&63]+B64[n>>12&63]+(i+1<bytes.length?B64[n>>6&63]:'')+(i+2<bytes.length?B64[n&63]:'');}return out;}
/** Canonical 43-char base64url encoding of exactly 32 bytes (last char carries 4 bits). */
export function isDerivedCompanionRelayRoomId(value){return typeof value==='string'&&/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);}
export function isCompanionRelayHostToken(value){return typeof value==='string'&&/^[A-Za-z0-9_-]{43,128}$/.test(value);}
export async function deriveCompanionRelayRoomId(hostToken,cryptoProvider=globalThis.crypto){
 if(!isCompanionRelayHostToken(hostToken))throw Error('relay_host_token_invalid');
 const digest=await cryptoProvider.subtle.digest('SHA-256',new TextEncoder().encode(COMPANION_RELAY_ROOM_LABEL+hostToken));
 return base64url(new Uint8Array(digest));
}
