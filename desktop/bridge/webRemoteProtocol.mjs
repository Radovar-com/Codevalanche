import { createWebRemoteKeys, publicWebRemoteKeys, validateWebRemotePublicKeys, fingerprintWebRemoteKeys, deriveWebRemoteCredentials, verifyWebRemoteRequest, signWebRemoteRequest } from '../../web-remote/keys.mjs'
import { WEB_REMOTE_PAIRING_DEVICE, createWebRemoteNonce, createWebRemotePairingCode, deriveWebRemotePairing, formatWebRemotePairingCode, webRemoteCommitment, webRemoteMatchingCode, webRemotePairingUrl } from '../../web-remote/pairingCode.mjs'
import { hash } from './relay/crypto.mjs'

const fail = reason => { throw Error(`web_remote_${reason}`) }
const encoder = new TextEncoder()
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const json = (requestId, status, body) => ({ requestId, status, contentType: 'application/json', responseHeaders: {}, bodyBase64: Buffer.from(JSON.stringify(body)).toString('base64') })
const exact = (value, fields) => record(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',')
const MAX_FAILURES = 3
// Room for the browser's last poll after an approval near the deadline.
const LANE_GRACE_MS = 30_000

/** Encrypted relay endpoint only. This module opens no listener and accepts no
 * arbitrary upstream URL. Existing transport binds deviceHeaders.device-id to
 * the frame's authenticated device before calling handle. Owner methods never
 * enter either dispatch table. Grants and ECDH keys live only in this process.
 *
 * Two lanes: handlePairing serves the short-lived room derived from the code
 * the PC shows (see web-remote/pairingCode.mjs); handle serves the web room
 * and only browsers the PC approved. */
export function createWebRemoteProtocol({ authority, roomId, url, dispatch, now = Date.now } = {}) {
  if (!authority || typeof dispatch !== 'function') fail('protocol_configuration')
  const paired = new Map(), receipts = new Map()
  let pairing = null, opening = 0, budgetStarted = 0, budgetUsed = 0
  function prune() {
    const snapshot = authority.snapshot()
    const live = new Set([...snapshot.pending, ...snapshot.matching, ...snapshot.browsers].map(item => item.requestId))
    for (const id of paired.keys()) if (!live.has(id)) { paired.delete(id); receipts.delete(id) }
    if (pairing && (!snapshot.enabled || now() >= pairing.laneUntil)) closePairing(snapshot)
    return snapshot
  }
  function budget() {
    const time = now()
    if (!budgetStarted || time - budgetStarted >= 60_000) { budgetStarted = time; budgetUsed = 0 }
    if (++budgetUsed > 120) fail('rate_limited')
  }
  /** Ends the pairing room. A request it produced that the PC has not approved
   * goes with it; an approved browser already has its own web-room key. */
  function closePairing(snapshot = authority.snapshot()) {
    const requestId = pairing?.requestId
    pairing = null
    receipts.delete(WEB_REMOTE_PAIRING_DEVICE)
    if (requestId && !snapshot.browsers.some(item => item.requestId === requestId)) { authority.deny(requestId); paired.delete(requestId) }
  }
  async function openPairing() {
    prune()
    if (pairing) closePairing()
    const ticket = ++opening
    const invitation = authority.openPairing()
    const code = createWebRemotePairingCode()
    const [lane, keys] = await Promise.all([deriveWebRemotePairing(code, invitation.owner), createWebRemoteKeys()])
    const publicKeys = await publicWebRemoteKeys(keys), desktopFingerprint = await fingerprintWebRemoteKeys(publicKeys)
    if (ticket !== opening || !authority.snapshot().enabled || invitation.expiresAt <= now()) fail('off')
    pairing = { nonce: invitation.nonce, expiresAt: invitation.expiresAt, laneUntil: invitation.expiresAt, failures: 0, lane, keys, publicKeys, desktopFingerprint,
      desktopNonce: createWebRemoteNonce(), offer: null, requestId: null }
    return { code: formatWebRemotePairingCode(code), expiresAt: invitation.expiresAt,
      lane: { roomId: lane.roomId, url: webRemotePairingUrl(url, lane.roomId), hostToken: lane.hostToken } }
  }
  function pairingRoom() { prune(); return pairing?.lane.roomId ?? null }
  function pairingDescriptors() { prune(); return pairing ? [pairing.lane.device] : [] }
  function descriptors() {
    const snapshot = prune()
    return snapshot.browsers.map(browser => paired.get(browser.requestId)?.descriptor).filter(Boolean)
  }
  async function proof(keys, signed, signature, deviceId, packetId) {
    if (!record(signed) || signed.requestId !== packetId || !Number.isSafeInteger(signed.timestamp) || Math.abs(now() - signed.timestamp) >= 30_000) fail('proof_invalid')
    const bytes = new TextEncoder().encode(JSON.stringify(signed))
    if (bytes.length > 256 * 1024 || !await verifyWebRemoteRequest(keys, signed, signature)) fail('proof_invalid')
    const currentTime = now()
    let used = receipts.get(deviceId)
    if (!used) receipts.set(deviceId, used = new Map())
    for (const [id, expires] of used) if (expires <= currentTime) used.delete(id)
    if (used.has(packetId)) fail('replay_rejected')
    if (used.size >= 128) fail('capacity')
    // Retain through the future timestamp's entire acceptance window, including
    // the allowed clock skew. Restart destroys every grant, not these receipts alone.
    used.set(packetId, Math.max(currentTime, signed.timestamp) + 30_000)
  }
  function parse(packet, anonymous) {
    const fields = ['requestId', 'method', 'path', 'deviceHeaders', 'bodyBase64']
    if (!(exact(packet, fields) || exact(packet, [...fields, 'timeoutMs'])) || packet.method !== 'POST' || packet.path !== '/web-remote'
      || !exact(packet.deviceHeaders, ['x-codevalanche-device-id']) || typeof packet.bodyBase64 !== 'string' || packet.bodyBase64.length > 360_000) fail('request_invalid')
    const bytes = Buffer.from(packet.bodyBase64, 'base64')
    if (bytes.toString('base64') !== packet.bodyBase64 || bytes.length > 256 * 1024) fail('request_invalid')
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    // Before its user confirmed the matching code a browser sends no account token.
    if (!exact(payload, ['token', 'signed', 'signature']) && !(anonymous && exact(payload, ['signed', 'signature']))) fail('request_invalid')
    return { payload, deviceId: packet.deviceHeaders['x-codevalanche-device-id'] }
  }
  /** Step 1: the browser's keys and its commitment; the PC answers with its
   * own keys and nonce. Nothing is shown on the PC yet. */
  async function offer({ signed, signature }, packetId) {
    const current = pairing
    if (!current || current.offer || now() >= current.expiresAt || signed?.sessionId !== WEB_REMOTE_PAIRING_DEVICE || signed.method !== 'POST'
      || !exact(signed.body, ['keys', 'commitment', 'browser', 'os']) || !/^[a-f0-9]{64}$/.test(signed.body.commitment) || typeof signed.accountSessionId !== 'string') fail('pairing_invalid')
    const clientKeys = validateWebRemotePublicKeys(signed.body.keys)
    await proof(clientKeys, signed, signature, WEB_REMOTE_PAIRING_DEVICE, packetId)
    const clientFingerprint = await fingerprintWebRemoteKeys(clientKeys)
    if (pairing !== current || current.offer) fail('pairing_invalid')
    current.offer = { clientKeys, clientFingerprint, commitment: signed.body.commitment, browser: signed.body.browser, os: signed.body.os, accountSessionId: signed.accountSessionId }
    return { desktopKeys: current.publicKeys, desktopNonce: current.desktopNonce }
  }
  /** Step 2: the browser opens its commitment. Both sides now compute the same
   * matching code; the PC signs it with the key the code pins. */
  async function reveal({ signed, signature }, packetId) {
    const current = pairing, offered = current?.offer
    if (!offered || current.requestId || signed?.sessionId !== WEB_REMOTE_PAIRING_DEVICE || signed.method !== 'POST' || signed.accountSessionId !== offered.accountSessionId
      || !exact(signed.body, ['nonce']) || !/^[a-f0-9]{64}$/.test(signed.body.nonce)) fail('pairing_invalid')
    await proof(offered.clientKeys, signed, signature, WEB_REMOTE_PAIRING_DEVICE, packetId)
    if (pairing !== current || current.requestId) fail('pairing_invalid')
    if (await webRemoteCommitment(offered.clientFingerprint, signed.body.nonce) !== offered.commitment) { if (pairing === current) closePairing(); fail('pairing_invalid') }
    const code = await webRemoteMatchingCode({ pairRoomId: current.lane.roomId, roomId, desktopFingerprint: current.desktopFingerprint,
      clientFingerprint: offered.clientFingerprint, desktopNonce: current.desktopNonce, browserNonce: signed.body.nonce })
    const keyFingerprint = await hash(encoder.encode(JSON.stringify([offered.clientFingerprint, current.desktopFingerprint])))
    if (pairing !== current || current.requestId) fail('pairing_invalid')
    const pending = authority.requestPairing({ invitation: current.nonce, keyFingerprint, browserKeyFingerprint: offered.clientFingerprint, browser: offered.browser, os: offered.os, code })
    current.requestId = pending.requestId
    current.laneUntil = pending.expiresAt + LANE_GRACE_MS
    const descriptor = { roomId, deviceId: pending.requestId, epoch: 1, keyKind: 'device' }
    descriptor.webCredentials = await deriveWebRemoteCredentials(current.keys.exchange, offered.clientKeys, descriptor)
    paired.set(pending.requestId, { descriptor, publicKeys: offered.clientKeys, accountSessionId: offered.accountSessionId, pairing: current })
    const attestation = { sessionId: WEB_REMOTE_PAIRING_DEVICE, accountSessionId: offered.accountSessionId, requestId: pending.requestId, method: 'POST', path: '/web-remote/pair-result',
      body: { clientFingerprint: offered.clientFingerprint, roomId, url, code, expiresAt: pending.expiresAt }, timestamp: now() }
    const desktopSignature = await signWebRemoteRequest(current.keys.signing.privateKey, attestation)
    if (!authority.snapshot().matching.some(item => item.requestId === pending.requestId)) fail('not_approved')
    return { state: 'matching', requestId: pending.requestId, code, expiresAt: pending.expiresAt, attestation, desktopSignature }
  }
  async function pairingLane(packet, signal) {
    signal?.throwIfAborted()
    budget()
    prune()
    const { payload, deviceId } = parse(packet, true)
    if (deviceId !== WEB_REMOTE_PAIRING_DEVICE || !pairing) fail('not_approved')
    const { signed, signature, token } = payload
    if (signed?.path === '/web-remote/pair' || signed?.path === '/web-remote/reveal') {
      try { return await (signed.path === '/web-remote/pair' ? offer : reveal)(payload, packet.requestId) }
      catch (error) {
        // A wrong guess at a step costs the code; a few of them close it.
        if (error?.message !== 'web_remote_replay_rejected' && pairing && ++pairing.failures >= MAX_FAILURES) closePairing()
        throw error
      }
    }
    const pendingId = signed?.body?.pendingId, item = paired.get(pendingId)
    if (!item || item.pairing !== pairing || signed.sessionId !== pendingId || signed.accountSessionId !== item.accountSessionId || !exact(signed.body, ['pendingId'])) fail('not_approved')
    await proof(item.publicKeys, signed, signature, deviceId, packet.requestId)
    if (signed.path === '/web-remote/cancel-pairing') {
      authority.deny(pendingId)
      paired.delete(pendingId)
      if (pairing === item.pairing) closePairing()
      return { ok: true }
    }
    if (signed.path === '/web-remote/confirm') return authority.confirmPairing(pendingId, token, signed.accountSessionId, signal)
    if (signed.path === '/web-remote/poll') {
      const status = await authority.pairingStatus(pendingId, token, signal)
      if (status.state === 'approved' && pairing === item.pairing) pairing.laneUntil = Math.min(pairing.laneUntil, now() + 5_000)
      return status
    }
    fail('request_invalid')
  }
  async function process(packet, signal) {
    signal?.throwIfAborted()
    budget()
    prune()
    const { payload, deviceId } = parse(packet, false)
    const { signed, signature, token } = payload
    const item = paired.get(deviceId)
    if (!item || signed?.sessionId !== deviceId || signed.accountSessionId !== item.accountSessionId) fail('not_approved')
    await proof(item.publicKeys, signed, signature, deviceId, packet.requestId)
    // The signed proof already shows this is the browser's own key; signing out
    // needs no account check and can end only this one browser.
    if (signed.path === '/web-remote/logout') {
      if (!exact(signed.body, [])) fail('request_invalid')
      // Refuse it from now on, but drop its relay key only after this reply
      // is on its way: revoking first would cut the channel that carries it.
      paired.delete(deviceId)
      setTimeout(() => authority.revoke(deviceId), 1_000).unref?.()
      return { ok: true }
    }
    if (signed.path === '/web-remote/activity') {
      return authority.execute({ sessionId: deviceId, token, method: 'GET', path: '/mirror/runs', signal }, async () => {
        authority.activity(deviceId)
        return { ok: true }
      })
    }
    const result = await authority.execute({ sessionId: deviceId, token, method: signed.method, path: signed.path,
      body: signed.method === 'GET' && signed.body === null ? undefined : signed.body, signal }, dispatch)
    if (!result || !Number.isInteger(result.status) || typeof result.text !== 'string' || Buffer.byteLength(result.text) > 16 * 1024 * 1024) fail('upstream_invalid')
    return { upstream: result }
  }
  async function respond(packet, operation) {
    try {
      const result = await operation
      if (result?.upstream) return { requestId: packet.requestId, status: result.upstream.status, contentType: 'application/json', responseHeaders: {}, bodyBase64: Buffer.from(result.upstream.text).toString('base64') }
      return json(packet.requestId, ['pending', 'matching'].includes(result.state) ? 202 : 200, result)
    } catch (error) {
      const reason = error instanceof Error ? error.message : ''
      const status = reason === 'web_remote_account_unavailable' ? 503 : reason === 'web_remote_replay_rejected' ? 409 : /web_remote_(rate_limited|capacity)/.test(reason) ? 429
        : reason === 'web_remote_route_refused' ? 403 : /web_remote_(request_invalid|pairing_invalid)/.test(reason) ? 400 : 401
      return json(packet?.requestId, status, { ok: false, error: status === 503 ? 'web_remote_unavailable' : status === 429 ? 'web_remote_rate_limited' : status === 403 ? 'web_remote_pc_action_required' : 'web_remote_access_refused' })
    }
  }
  const handle = (packet, { signal } = {}) => respond(packet, process(packet, signal))
  const handlePairing = (packet, { signal } = {}) => respond(packet, pairingLane(packet, signal))
  function close() { pairing = null; paired.clear(); receipts.clear() }
  return Object.freeze({ openPairing, closePairing: () => { if (pairing) closePairing() }, pairingRoom, pairingDescriptors, descriptors, handle, handlePairing, close })
}
