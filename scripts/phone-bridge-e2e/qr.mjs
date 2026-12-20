// The phone's pairing-QR parser, ported rule by rule from the phone app
// (src/features/transport/pairingQr.ts + companionRelayContext.ts, READ-ONLY
// source). It is deliberately as strict as the phone: a bridge whose QR this
// refuses would be refused by the real app too.
import { Buffer } from 'node:buffer'

const CODE = /^[0-9]{6}$/, NONCE = /^[0-9a-f]{64}$/, SPKI = /^[A-Za-z0-9+/_-]{43}=?$/
const ID = /^[A-Za-z0-9_-]{1,128}$/
export const PAIRING_SCHEMES = ['creatormobile', 'codevalanchemobile']
const MAX_INTENT = 16384

export function normalizeSpkiPin(pin) {
  if (typeof pin !== 'string' || !SPKI.test(pin)) return null
  const std = pin.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4)
  return Buffer.from(padded, 'base64').length === 32 ? padded : null
}
export function deriveBridgeIdFromPin(pin) {
  const bytes = Buffer.from(pin.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  return bytes.length === 32 ? bytes.subarray(0, 8).toString('hex') : null
}
/** The `relay` block of a v3 QR: exactly {epoch,pairDeviceId,roomId,url,v}. */
export function parseRelayQrDescriptor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (Object.keys(value).sort().join(',') !== 'epoch,pairDeviceId,roomId,url,v') return null
  if (value.v !== 1 || !ID.test(value.roomId) || typeof value.url !== 'string' || value.url.length > 2048
    || !Number.isSafeInteger(value.epoch) || value.epoch < 1 || !ID.test(value.pairDeviceId)) return null
  try {
    const url = new URL(value.url)
    if (url.protocol !== 'wss:' || url.username || url.password || url.search || value.url.includes('#')
      || url.pathname !== `/v1/companion-relay/${value.roomId}` || url.href !== value.url) return null
  } catch { return null }
  return { v: 1, url: value.url, roomId: value.roomId, epoch: value.epoch, pairDeviceId: value.pairDeviceId }
}
/** The relay descriptor a /pair reply carries: exactly {epoch,roomId,url,v}. */
export function parseRelayDescriptor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'epoch,roomId,url,v') return null
  const parsed = parseRelayQrDescriptor({ ...value, pairDeviceId: 'x' })
  return parsed ? { v: 1, url: parsed.url, roomId: parsed.roomId, epoch: parsed.epoch } : null
}
export function unwrapPairingIntent(raw) {
  if (typeof raw !== 'string' || !raw.length || raw.length > MAX_INTENT) return null
  if (raw.trimStart().startsWith('{')) return raw
  let url
  try { url = new URL(raw) } catch { return null }
  const custom = PAIRING_SCHEMES.some(s => url.protocol === `${s}:`) && url.hostname === 'pair' && (url.pathname === '' || url.pathname === '/')
  if (!custom || url.hash) return null
  const payload = url.searchParams.get('payload')
  return payload && payload.length <= MAX_INTENT ? payload : null
}
/** Returns the parsed QR or null (never throws), exactly like the phone. */
export function parsePairingQrPayload(raw, now = Date.now()) {
  const text = unwrapPairingIntent(raw)
  if (text === null) return null
  let record
  try { record = JSON.parse(text) } catch { return null }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null
  const version = record.v === 2 ? 2 : record.v === 3 ? 3 : null
  if (version === null) return null
  const code = typeof record.code === 'string' && CODE.test(record.code) ? record.code : ''
  if (!code) return null
  const rawEndpoints = Array.isArray(record.endpoints) ? record.endpoints : []
  const endpoints = rawEndpoints.filter(e => typeof e === 'string' && /^https:\/\/[^\s]{1,200}$/.test(e))
  if (!endpoints.length || endpoints.length !== rawEndpoints.length) return null
  const bridgeId = typeof record.bridgeId === 'string' && record.bridgeId ? record.bridgeId : null
  const tls = record.tls && typeof record.tls === 'object' && !Array.isArray(record.tls) ? record.tls : null
  const tlsSpkiSha256 = tls && typeof tls.spkiSha256 === 'string' ? normalizeSpkiPin(tls.spkiSha256) : null
  if (!bridgeId || !tlsSpkiSha256 || bridgeId !== deriveBridgeIdFromPin(tlsSpkiSha256)) return null
  const nonce = typeof record.nonce === 'string' && NONCE.test(record.nonce) ? record.nonce : null
  if (version === 3 && !nonce) return null
  const expiresAt = typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) ? record.expiresAt : null
  if (expiresAt === null || now > expiresAt) return null
  const relay = Object.hasOwn(record, 'relay') ? parseRelayQrDescriptor(record.relay) : undefined
  if (relay === null || (relay !== undefined && (version !== 3 || !nonce))) return null
  return { version, code, endpoints, expiresAt, bridgeId, tlsSpkiSha256, nonce, ...(relay ? { relay } : {}) }
}
