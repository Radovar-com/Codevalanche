// The phone's request wire, as a Node client: HMAC signing exactly like
// bridgeClient.ts (buildSignaturePayload / buildSignedHeaders) and an SPKI-pinned
// HTTPS transport like the native pinned-fetch module (pin checked on the
// served leaf certificate, no hostname check, no unpinned fallback).
import { createHash, createHmac, X509Certificate } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { Buffer } from 'node:buffer'

export const DEVICE_ID_HEADER = 'x-codevalanche-device-id'
export const DEVICE_TIMESTAMP_HEADER = 'x-codevalanche-device-timestamp'
export const DEVICE_SIGNATURE_HEADER = 'x-codevalanche-device-signature'

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
/** `METHOD\npath\ntimestamp\nsha256hex(body)` — byte-identical to the phone. */
export const buildSignaturePayload = ({ method, path, timestamp, body }) =>
  `${method.toUpperCase()}\n${path}\n${timestamp}\n${sha256Hex(body ?? '')}`
export const buildSignedHeaders = (pairing, { method, path, timestamp, body }) => ({
  [DEVICE_ID_HEADER]: pairing.deviceId,
  [DEVICE_TIMESTAMP_HEADER]: String(timestamp),
  [DEVICE_SIGNATURE_HEADER]: createHmac('sha256', pairing.deviceSecret).update(buildSignaturePayload({ method, path, timestamp, body }), 'utf8').digest('hex'),
})
/** A signed request as the phone would build it. `path` includes the query. */
export function signedRequest(pairing, method, path, bodyObject, now = Date.now()) {
  const body = bodyObject === undefined ? undefined : JSON.stringify(bodyObject ?? {})
  return {
    method, path, body,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...buildSignedHeaders(pairing, { method, path, timestamp: now, body }) },
  }
}

/** A transport result, whatever carried it. `bytes` is the response body size on the wire (decoded). */
export class WireResponse {
  constructor({ status, headers, bodyBytes, ms }) {
    this.status = status; this.headers = headers; this.bodyBytes = bodyBytes; this.ms = ms
  }
  get ok() { return this.status >= 200 && this.status < 300 }
  get bytes() { return this.bodyBytes.length }
  text() { return new TextDecoder('utf-8', { fatal: true }).decode(this.bodyBytes) }
  json() { return JSON.parse(this.text()) }
  header(name) { return this.headers[name.toLowerCase()] ?? null }
}

/** LAN transport: HTTPS pinned to ONE SPKI. Rejects on pin mismatch; never downgrades. */
export function createPinnedHttpsTransport(baseUrl, spkiSha256) {
  const origin = new URL(baseUrl)
  if (origin.protocol !== 'https:') throw Object.assign(Error('pinned_transport_requires_https'), { code: 'pinned_transport_requires_https' })
  return {
    kind: 'lan', baseUrl: origin.origin,
    request({ method = 'GET', path, headers = {}, body, timeoutMs = 8000 }) {
      const started = performance.now()
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : Buffer.from(body, 'utf8')
        const req = httpsRequest({
          hostname: origin.hostname, port: origin.port || 443, method, path, agent: false,
          rejectUnauthorized: false, checkServerIdentity: () => undefined,
          headers: { ...headers, ...(payload ? { 'content-length': payload.length } : {}) },
        }, (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const out = {}
            for (const [k, v] of Object.entries(res.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
            resolve(new WireResponse({ status: res.statusCode, headers: out, bodyBytes: new Uint8Array(Buffer.concat(chunks)), ms: performance.now() - started }))
          })
          res.on('error', reject)
        })
        req.once('socket', (socket) => {
          const verify = () => {
            try {
              const cert = new X509Certificate(socket.getPeerCertificate().raw)
              const pin = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
              if (pin !== spkiSha256) req.destroy(Object.assign(Error('pin_mismatch'), { code: 'pin_mismatch' }))
            } catch (error) { req.destroy(error) }
          }
          if (socket.connecting || !socket.encrypted) socket.once('secureConnect', verify); else verify()
        })
        req.setTimeout(timeoutMs, () => req.destroy(Object.assign(Error('timeout'), { code: 'timeout' })))
        req.once('error', reject)
        if (payload) req.write(payload)
        req.end()
      })
    },
    close() {},
  }
}

/** The phone's liveness probe: unsigned GET /health, never throws. */
export async function probeBridge(transport, timeoutMs = 4000) {
  try {
    const res = await transport.request({ method: 'GET', path: '/health', timeoutMs })
    if (!res.ok) return { reachable: false }
    const p = res.json()
    return { reachable: true, pairingOpen: p?.pairingOpen === true, pairedDevices: typeof p?.pairedDevices === 'number' ? p.pairedDevices : 0, host: typeof p?.host === 'string' ? p.host : null }
  } catch { return { reachable: false } }
}

/** Redeem a pairing secret (nonce preferred when scanned, code when typed). Exactly one secret. */
export async function pairOver(transport, secret, deviceName) {
  const body = JSON.stringify(secret.nonce !== undefined ? { nonce: secret.nonce, name: deviceName } : { code: secret.code, name: deviceName })
  const res = await transport.request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json' }, body })
  return res
}
