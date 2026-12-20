import { b64, unb64, hash, tokenHash, id } from '../cloudflare/companion/crypto.mjs'

const encoder = new TextEncoder()
const refuse = () => { throw Error('web_remote_keys_invalid') }
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',')

/** Private keys are never exported, wrapped as JSON, or passed to the relay.
 * Structured cloning into IndexedDB preserves their nonextractable flag. */
export async function createWebRemoteKeys(provider = globalThis.crypto) {
  return {
    signing: await provider.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']),
    exchange: await provider.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
  }
}
function validatePublicKey(key) {
  if (!exact(key, ['kty', 'crv', 'x', 'y']) || key.kty !== 'EC' || key.crv !== 'P-256' || typeof key.x !== 'string' || typeof key.y !== 'string'
    || key.x.length !== 43 || key.y.length !== 43 || unb64(key.x).length !== 32 || unb64(key.y).length !== 32) refuse()
  return { kty: 'EC', crv: 'P-256', x: key.x, y: key.y }
}
export function validateWebRemotePublicKeys(value) {
  if (!exact(value, ['signing', 'exchange'])) refuse()
  return { signing: validatePublicKey(value.signing), exchange: validatePublicKey(value.exchange) }
}
export async function publicWebRemoteKeys(keys, provider = globalThis.crypto) {
  const pick = key => ({ kty: key.kty, crv: key.crv, x: key.x, y: key.y })
  return validateWebRemotePublicKeys({
    signing: pick(await provider.subtle.exportKey('jwk', keys.signing.publicKey)),
    exchange: pick(await provider.subtle.exportKey('jwk', keys.exchange.publicKey)),
  })
}
export async function fingerprintWebRemoteKeys(keys, provider = globalThis.crypto) {
  return hash(encoder.encode(JSON.stringify(validateWebRemotePublicKeys(keys))), provider)
}
export async function deriveWebRemoteCredentials(exchange, peer, context, provider = globalThis.crypto) {
  const publicKeys = validateWebRemotePublicKeys(peer)
  if (!id(context?.roomId) || !id(context.deviceId) || !Number.isSafeInteger(context.epoch) || context.epoch < 1 || context.keyKind !== 'device'
    || exchange?.privateKey?.extractable !== false || exchange.privateKey.algorithm.name !== 'ECDH') refuse()
  const imported = await provider.subtle.importKey('jwk', publicKeys.exchange, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await provider.subtle.deriveBits({ name: 'ECDH', public: imported }, exchange.privateKey, 256))
  let material
  try { material = await provider.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits', 'deriveKey']) }
  finally { shared.fill(0) }
  const binding = JSON.stringify([context.roomId, context.deviceId, context.epoch, context.keyKind])
  const parameters = purpose => ({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(context.roomId), info: encoder.encode(`Codevalanche web remote ${purpose} v1 ${binding}`) })
  const key = await provider.subtle.deriveKey(parameters('encryption'), material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const routeToken = b64(new Uint8Array(await provider.subtle.deriveBits(parameters('routing'), material, 256)))
  return { key, routeToken, routeTokenHash: await tokenHash(routeToken, provider) }
}
function requestBytes(input) {
  if (!exact(input, ['sessionId', 'accountSessionId', 'requestId', 'method', 'path', 'body', 'timestamp']) || !id(input.sessionId) || !id(input.accountSessionId) || !id(input.requestId)
    || !['GET', 'POST'].includes(input.method) || typeof input.path !== 'string' || input.path.length > 4096 || !Number.isSafeInteger(input.timestamp) || input.timestamp < 1) refuse()
  const bytes = encoder.encode(JSON.stringify(['Codevalanche web remote proof v1', input.sessionId, input.accountSessionId, input.requestId, input.method, input.path, input.body, input.timestamp]))
  if (bytes.length > 256 * 1024) refuse()
  return bytes
}
export async function signWebRemoteRequest(privateKey, input, provider = globalThis.crypto) {
  if (privateKey?.extractable !== false || privateKey?.algorithm?.name !== 'ECDSA') refuse()
  return b64(new Uint8Array(await provider.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, requestBytes(input))))
}
export async function verifyWebRemoteRequest(publicKeys, input, signature, provider = globalThis.crypto) {
  try {
    if (typeof signature !== 'string' || signature.length !== 86) return false
    const peer = validateWebRemotePublicKeys(publicKeys)
    const key = await provider.subtle.importKey('jwk', peer.signing, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    return await provider.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(signature), requestBytes(input))
  } catch { return false }
}
