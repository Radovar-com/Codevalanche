import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { mintSelfSignedCertificate } from '../scripts/phone-bridge-e2e/tls.mjs'
import { parsePairingQrPayload, deriveBridgeIdFromPin } from '../scripts/phone-bridge-e2e/qr.mjs'
import { buildSignaturePayload as probeSignaturePayload, buildSignedHeaders } from '../scripts/phone-bridge-e2e/wire.mjs'
import { buildSignaturePayload, signRequest } from '../desktop/bridge/pairing.mjs'
import { runProbe, LIVE_RELAY_ORIGIN } from '../scripts/phone-bridge-e2e-probe.mjs'
import { createHostProcessAdapter } from '../scripts/phone-bridge-e2e/host-adapter.mjs'

const PIN = Buffer.alloc(32, 7).toString('base64')
const qr = (over = {}) => JSON.stringify({ v: 3, code: '123456', nonce: 'a'.repeat(64), endpoints: ['https://192.168.1.2:7788'], expiresAt: Date.now() + 60000,
  bridgeId: deriveBridgeIdFromPin(PIN), tls: { spkiSha256: PIN }, ...over })

test('the minted certificate is self-consistent and its pin is the SPKI digest', () => {
  const minted = mintSelfSignedCertificate()
  const cert = new X509Certificate(minted.certPem)
  assert.equal(cert.verify(cert.publicKey), true)
  assert.equal(createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64'), minted.spkiSha256)
})

test('probe signatures are byte-identical to the desktop verifier\'s', () => {
  const input = { method: 'post', path: '/companion/runs?x=1', timestamp: 1234567890123, body: '{"a":"é"}' }
  assert.equal(probeSignaturePayload(input), buildSignaturePayload(input))
  const headers = buildSignedHeaders({ deviceId: 'dev_1', deviceSecret: 'b'.repeat(64) }, input)
  assert.equal(headers['x-codevalanche-device-signature'], signRequest('b'.repeat(64), buildSignaturePayload(input)))
})

test('the QR parser follows the phone: strict v3, pin/bridge-id agreement, https only, relay block shape', () => {
  assert.ok(parsePairingQrPayload(qr()))
  assert.ok(parsePairingQrPayload(`codevalanchemobile://pair?payload=${encodeURIComponent(qr())}`), 'deep link spelling')
  assert.equal(parsePairingQrPayload(qr({ v: 1 })), null)
  assert.equal(parsePairingQrPayload(qr({ nonce: undefined })), null, 'v3 needs its nonce')
  assert.equal(parsePairingQrPayload(qr({ expiresAt: Date.now() - 1 })), null)
  assert.equal(parsePairingQrPayload(qr({ bridgeId: '0000000000000000' })), null, 'edited identity')
  assert.equal(parsePairingQrPayload(qr({ endpoints: ['https://a:1', 'http://b:2'] })), null, 'one http endpoint refuses the whole payload')
  const room = 'r'.repeat(43), relay = { v: 1, url: `wss://relay.example/v1/companion-relay/${room}`, roomId: room, epoch: 1, pairDeviceId: 'pair_x' }
  assert.deepEqual(parsePairingQrPayload(qr({ relay })).relay, relay)
  assert.equal(parsePairingQrPayload(qr({ relay: { ...relay, extra: 1 } })), null, 'closed key set')
  assert.equal(parsePairingQrPayload(qr({ relay: { ...relay, url: 'ws://relay.example/x' } })), null)
})

// The Rust host (examples/phone_bridge_host.rs, the bridge the installed app runs in
// process). Opt in with PHONE_E2E_RUST_HOST=<path to the built phone_bridge_host.exe>;
// with PHONE_E2E_LIVE_RELAY=1 too, it also goes through the live relay.
const rustHost = process.env.PHONE_E2E_RUST_HOST
const rustAdapter = () => createHostProcessAdapter({ command: rustHost, label: 'rust-host' })
test('end to end over LAN against the Rust bridge: every probe step passes, no relay block', { timeout: 120000, skip: rustHost ? false : 'set PHONE_E2E_RUST_HOST' }, async () => {
  const result = await runProbe({ adapter: rustAdapter(), relayOrigin: null })
  assert.deepEqual(result.steps.filter(s => s.status === 'FAIL'), [])
  assert.deepEqual(result.steps.filter(s => s.status === 'PASS').map(s => s.id), ['0', '1', '2', '2b', '3', '3b', '4', '5', '6', '2c'])
})
test('end to end through the live relay against the Rust bridge: all 13 steps pass', { timeout: 180000, skip: rustHost && process.env.PHONE_E2E_LIVE_RELAY === '1' ? false : 'set PHONE_E2E_RUST_HOST and PHONE_E2E_LIVE_RELAY=1' }, async () => {
  const result = await runProbe({ adapter: rustAdapter(), relayOrigin: LIVE_RELAY_ORIGIN })
  assert.deepEqual(result.steps.filter(s => s.status === 'FAIL'), [])
  assert.deepEqual(result.steps.map(s => s.id).sort(), ['0', '1', '2', '2b', '2c', '3', '3b', '4', '5', '6', '6r', '7', '7p'])
  assert.ok(result.steps.every(s => s.status === 'PASS'))
})
