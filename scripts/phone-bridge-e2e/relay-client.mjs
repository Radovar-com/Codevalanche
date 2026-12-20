// The phone's relay path as a Node client. The protocol is NOT re-implemented:
// the phone ships a byte-identical copy of cloudflare/companion/{crypto,
// transport,requestChannel}.mjs (src/features/transport/relay/), so this imports
// the repo's copies. What is phone-specific and mirrored here (from
// nativeRelayChannel.ts, companionRelayContext.ts, relayFetchAdapter.ts):
//  - the WebSocket upgrade carries `Origin: https://<relay host>` (Expo cannot
//    send an upgrade without Origin; the relay worker admits that one origin);
//  - request bytes: only GET/POST, only the three device headers plus
//    content-type application/json, base64 body;
//  - reply bytes: canonical base64, response headers limited to the three
//    long-poll/fingerprint names, valid UTF-8 text.
import { Buffer } from 'node:buffer'
import WebSocket from 'ws'
import { CompanionEncryptedTransport } from '../../cloudflare/companion/transport.mjs'
import { createAuthenticatedRelayChannel } from '../../cloudflare/companion/requestChannel.mjs'
import { WireResponse, DEVICE_ID_HEADER, DEVICE_TIMESTAMP_HEADER, DEVICE_SIGNATURE_HEADER } from './wire.mjs'

/** The Origin the phone states on the relay WebSocket (companionRelaySocketOrigin). */
export function companionRelaySocketOrigin(relayUrl) {
  const url = new URL(relayUrl)
  if (url.protocol !== 'wss:' || !url.host || url.username || url.password) throw Error('relay_origin_invalid')
  return `https://${url.host}`
}

/** In-memory stand-in for the phone's durable replay counters (kept across reconnects of one probe run). */
export function createMemoryReplayStore() {
  const rows = new Map()
  const key = (...parts) => JSON.stringify(parts)
  return { load: (room, device, epoch, direction) => rows.get(key(room, device, epoch, direction)) ?? 0,
    save: (room, device, epoch, direction, sequence) => { rows.set(key(room, device, epoch, direction), sequence) } }
}

const DEVICE_HEADERS = [DEVICE_ID_HEADER, DEVICE_TIMESTAMP_HEADER, DEVICE_SIGNATURE_HEADER]
const RESPONSE_HEADERS = new Set(['x-codevalanche-fingerprint', 'x-codevalanche-long-poll', 'x-codevalanche-latest-seq'])
const safeHeader = (v) => typeof v === 'string' && !/[\r\n\0]/.test(v)

/**
 * Open an authenticated relay channel as one device (pair key or device key).
 * `observed` receives {origin, closeCode} facts for the report.
 */
export async function openRelayChannel({ url, device, replayStore = createMemoryReplayStore(), signal = new AbortController().signal, observed = {} }) {
  const origin = companionRelaySocketOrigin(url)
  observed.origin = origin
  class PhoneSocket {
    constructor(target) {
      if (companionRelaySocketOrigin(target) !== origin) throw Error('relay_origin_invalid')
      this.socket = new WebSocket(target, { headers: { origin } })
      this.socket.on('unexpected-response', (_req, res) => { observed.upgradeStatus = res.statusCode })
      this.socket.on('close', (code) => { observed.closeCode = code })
    }
    get readyState() { return this.socket.readyState }
    send(data) { this.socket.send(data) }
    close() { try { this.socket.close() } catch { /* already closed */ } }
    addEventListener(type, listener) {
      if (type === 'message') this.socket.on('message', (data, isBinary) => listener({ data: isBinary ? data : data.toString('utf8') }))
      else if (type === 'error') this.socket.on('error', (error) => listener({ error }))
      else this.socket.on(type, (...args) => listener({ args }))
    }
    removeEventListener() {}
  }
  const transport = new CompanionEncryptedTransport({ enabled: true, url, roomId: device.roomId, device: { ...device }, cryptoProvider: globalThis.crypto, replayStore, WebSocketImpl: PhoneSocket })
  const channel = await createAuthenticatedRelayChannel(transport, { signal })
  return channel
}

function canonicalBase64(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Error('noncanonical base64')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw Error('noncanonical base64')
  return bytes
}

/** A transport with the same `request` shape as the LAN one, riding an open relay channel. */
export function createRelayTransport(channel, baseUrl) {
  const origin = new URL(baseUrl).origin
  return {
    kind: 'relay', baseUrl: origin,
    async request({ method = 'GET', path, headers = {}, body, timeoutMs = 8000 }) {
      method = method.toUpperCase()
      if (method !== 'GET' && method !== 'POST') throw Error('unsupported method')
      if (!/^\/[^#\\]*$/.test(path) || path.startsWith('//')) throw Error('missing path')
      const outHeaders = {}
      for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase()
        if ((!DEVICE_HEADERS.includes(key) && key !== 'content-type') || !safeHeader(value)) throw Error('private or invalid header')
        if (key === 'content-type' && value.toLowerCase() !== 'application/json') throw Error('unsupported content type')
        outHeaders[key] = value
      }
      const started = performance.now()
      const controller = new AbortController()
      const exchange = channel.openRequest({ method, path, headers: outHeaders, bodyBase64: Buffer.from(body ?? '', 'utf8').toString('base64') }, { signal: controller.signal, timeoutMs })
      const reply = await exchange.response
      if (reply.requestId !== exchange.requestId || !Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) throw Error('invalid reply')
      if (reply.contentType !== null && !safeHeader(reply.contentType)) throw Error('invalid reply')
      const out = {}
      if (reply.contentType !== null) out['content-type'] = reply.contentType
      for (const [name, value] of Object.entries(reply.responseHeaders)) {
        if (!RESPONSE_HEADERS.has(name) || !safeHeader(value)) throw Error(`unexpected reply header ${name}`)
        out[name] = value
      }
      const bytes = canonicalBase64(reply.bodyBase64)
      return new WireResponse({ status: reply.status, headers: out, bodyBytes: new Uint8Array(bytes), ms: performance.now() - started })
    },
    close() { channel.close() },
  }
}

/** The relay descriptor of a QR pair key. `secret` is the QR nonce. */
export const pairKeyDescriptor = (qr) => ({ roomId: qr.relay.roomId, deviceId: qr.relay.pairDeviceId, epoch: qr.relay.epoch, keyKind: 'pair', secret: qr.nonce, expiresAtMs: qr.expiresAt })
/** The relay descriptor of an issued device key (pairing reply `relay` block + deviceSecret). */
export const deviceKeyDescriptor = (relay, pairing) => ({ roomId: relay.roomId, deviceId: pairing.deviceId, epoch: relay.epoch, keyKind: 'device', secret: pairing.deviceSecret })
