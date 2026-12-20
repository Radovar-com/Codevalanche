import { b64, hash, id } from '../cloudflare/companion/crypto.mjs'
import { deriveCompanionRelayRoomId } from '../cloudflare/companion/room.mjs'

const encoder = new TextEncoder()
const refuse = () => { throw Error('web_remote_code_invalid') }
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
// Crockford base32: no I, L, O or U, so a typed code survives the usual mix-ups.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ITERATIONS = 200_000
export const WEB_REMOTE_PAIRING_DEVICE = 'web-pairing'

/** 8 symbols, 40 bits. 256 is a multiple of 32, so masking keeps it uniform. */
export function createWebRemotePairingCode(provider = globalThis.crypto) {
  return Array.from(provider.getRandomValues(new Uint8Array(8)), byte => ALPHABET[byte & 31]).join('')
}
export function normalizeWebRemotePairingCode(value) {
  if (typeof value !== 'string' || value.length > 32) return null
  const code = value.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(code) ? code : null
}
export const formatWebRemotePairingCode = code => `${code.slice(0, 4)}-${code.slice(4)}`

/** The typed code alone locates and opens a short-lived pairing room. PBKDF2
 * salted with the account id means the relay, which sees only the room id,
 * cannot test codes without also knowing whose PC it is; the code lives two
 * minutes and is consumed by the first browser that reaches the PC. Knowing
 * the code is not enough to be paired: both screens must then show the same
 * matching code, the browser user confirms it and the PC user approves. */
export async function deriveWebRemotePairing(code, ownerId, provider = globalThis.crypto) {
  const normalized = normalizeWebRemotePairingCode(code)
  if (!normalized || !id(ownerId)) refuse()
  const material = await provider.subtle.importKey('raw', encoder.encode(normalized), 'PBKDF2', false, ['deriveBits'])
  const bits = new Uint8Array(await provider.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS,
    salt: encoder.encode(`Codevalanche web remote pairing v1 ${ownerId}`) }, material, 512))
  const hostToken = b64(bits.subarray(0, 32)), secret = hex(bits.subarray(32))
  bits.fill(0)
  const roomId = await deriveCompanionRelayRoomId(hostToken, provider)
  return { hostToken, roomId, device: { roomId, deviceId: WEB_REMOTE_PAIRING_DEVICE, epoch: 1, keyKind: 'device', secret } }
}
export const webRemotePairingUrl = (relayUrl, roomId) => {
  const url = new URL(relayUrl)
  url.protocol = 'wss:'
  url.pathname = `/v1/companion-relay/${roomId}`
  return url.href
}

/** The browser commits to its nonce before it sees the PC's, and the PC shows
 * its nonce before it sees the browser's, so neither side (nor anyone holding
 * the code in between) can steer the matching code toward a chosen value. */
export function webRemoteCommitment(clientFingerprint, nonce, provider = globalThis.crypto) {
  return hash(encoder.encode(JSON.stringify(['Codevalanche web remote commitment v1', clientFingerprint, nonce])), provider)
}
export async function webRemoteMatchingCode({ pairRoomId, roomId, desktopFingerprint, clientFingerprint, desktopNonce, browserNonce }, provider = globalThis.crypto) {
  const digest = await hash(encoder.encode(JSON.stringify(['Codevalanche web remote matching code v2', pairRoomId, roomId, desktopFingerprint, clientFingerprint, desktopNonce, browserNonce])), provider)
  return String(Number.parseInt(digest.slice(0, 8), 16) % 1_000_000).padStart(6, '0')
}
export const createWebRemoteNonce = (provider = globalThis.crypto) => hex(provider.getRandomValues(new Uint8Array(32)))
