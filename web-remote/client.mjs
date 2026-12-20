import { CompanionEncryptedTransport } from '../cloudflare/companion/transport.mjs'
import { id } from '../cloudflare/companion/crypto.mjs'
import { ReconnectBackoff, raceReconnect } from '../cloudflare/companion/reconnect.mjs'
import { publicWebRemoteKeys, validateWebRemotePublicKeys, fingerprintWebRemoteKeys, deriveWebRemoteCredentials, signWebRemoteRequest, verifyWebRemoteRequest } from './keys.mjs'
import { WEB_REMOTE_PAIRING_DEVICE, createWebRemoteNonce, deriveWebRemotePairing, webRemoteCommitment, webRemoteMatchingCode, webRemotePairingUrl } from './pairingCode.mjs'

const fail = reason => { throw Error(`web_remote_${reason}`) }
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true })
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',')
function encode(value) {
  const bytes = encoder.encode(JSON.stringify(value))
  if (bytes.length > 256 * 1024) fail('request_invalid')
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}
function decode(value) {
  if (typeof value !== 'string' || value.length > 23 * 1024 * 1024) fail('response_invalid')
  const text = atob(value)
  if (text.length > 16 * 1024 * 1024 || btoa(text) !== value) fail('response_invalid')
  return JSON.parse(decoder.decode(Uint8Array.from(text, character => character.charCodeAt(0))))
}
/** The PC's web room, as the PC signed it. It must be on the configured relay. */
function webRoom(body, relayOrigin, now = Date.now()) {
  const url = new URL(body.url), allowed = new URL(relayOrigin)
  if (!id(body.roomId) || url.protocol !== 'wss:' || url.origin !== allowed.origin.replace('https:', 'wss:') || url.username || url.password || url.search || url.hash
    || url.pathname !== `/v1/companion-relay/${body.roomId}` || url.href !== body.url) fail('pairing_invalid')
  if (!Number.isSafeInteger(body.expiresAt) || body.expiresAt <= now || body.expiresAt > now + 300_000) fail('pairing_expired')
  return { roomId: body.roomId, url: body.url, expiresAt: body.expiresAt }
}
function labels() {
  const ua = globalThis.navigator?.userAgent ?? ''
  return { browser: /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Web browser',
    os: /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown' }
}

/** Each request is signed and encrypted by the maintained companion transport.
 * Credentials and approval descriptors are deliberately memory-only. Reload
 * requires PC approval again; IndexedDB retains nonextractable identity keys and
 * monotonic relay counters. There is no background queue or mutation retry.
 *
 * Pairing: the typed PC code opens a short-lived room (pairingCode.mjs); the
 * browser commits to a nonce, learns the PC keys, reveals the nonce, and shows
 * the matching code it computed itself. Its account token is sent only after
 * its user confirmed that the PC shows the same code. */
export class WebRemoteClient {
  #auth; #store; #relay; #Socket; #keys; #room; #web; #descriptor; #channel; #connectAbort
  #state = Object.freeze({ status: 'unpaired' }); #listeners = new Set(); #requests = new Map(); #generation = 0
  #disposed = false; #pollTimer; #sessionId; #accountSessionId; #lastActivity = 0; #matchingCode; #confirmed = false
  #backoff; #retryTimer; #waking = null; #wakeController = null; #diedDuringWake = false; #unwatch = () => {}
  constructor({ auth, keyStore, config, WebSocketImpl = globalThis.WebSocket, random = Math.random, wakeEvents = globalThis } = {}) {
    if (typeof auth?.credentials !== 'function' || typeof keyStore?.loadOrCreate !== 'function' || !keyStore.replayStore || typeof WebSocketImpl !== 'function') fail('configuration_required')
    const allowed = new URL(config?.relayOrigin)
    if (allowed.protocol !== 'https:' || allowed.href !== `${allowed.origin}/` || allowed.username || allowed.password) fail('configuration_required')
    this.#auth = auth; this.#store = keyStore; this.#relay = allowed.origin; this.#Socket = WebSocketImpl
    this.#backoff = new ReconnectBackoff({ random })
    this.#watch(wakeEvents)
  }
  /** Coming back (tab visible, network online, page restored) checks the link at once. */
  #watch(target) {
    if (typeof target?.addEventListener !== 'function') return
    const onWake = () => { if (target.document?.visibilityState === 'hidden') return; void this.wake().catch(() => {}) }
    const events = ['online', 'pageshow', 'focus'], doc = target.document
    for (const name of events) target.addEventListener(name, onWake)
    doc?.addEventListener?.('visibilitychange', onWake)
    this.#unwatch = () => { for (const name of events) target.removeEventListener(name, onWake); doc?.removeEventListener?.('visibilitychange', onWake) }
  }
  get state() { return this.#state }
  subscribe(callback) { this.#listeners.add(callback); return () => this.#listeners.delete(callback) }
  #emit(status, extra = {}) {
    if (this.#disposed) return
    this.#state = Object.freeze({ status, ...extra })
    for (const callback of this.#listeners) { try { callback(this.#state) } catch { /* A view cannot interrupt key cleanup. */ } }
  }
  #live(generation) { if (this.#disposed || generation !== this.#generation) fail('request_cancelled') }
  #closeChannel() {
    const controller = this.#connectAbort; this.#connectAbort = null; controller?.abort()
    const channel = this.#channel; this.#channel = null
    channel?.close()
    for (const request of this.#requests.values()) request.reject(Error(request.method === 'POST' ? 'web_remote_send_unknown' : 'web_remote_offline'))
  }
  #clear() {
    ++this.#generation; clearTimeout(this.#pollTimer); clearTimeout(this.#retryTimer); this.#closeChannel()
    this.#keys = this.#room = this.#web = this.#descriptor = this.#sessionId = this.#accountSessionId = this.#matchingCode = undefined
    this.#confirmed = false
  }
  async #open(descriptor, url, generation, controller) {
    this.#live(generation)
    const transport = new CompanionEncryptedTransport({ enabled: true, url, roomId: descriptor.roomId,
      device: descriptor, replayStore: this.#store.replayStore, WebSocketImpl: this.#Socket })
    const channel = await transport.connect({ signal: controller.signal, onResponse: packet => this.#receive(packet), onClose: () => this.#lost(controller, generation) })
    try { this.#live(generation); controller.signal.throwIfAborted() } catch (error) { channel.close(); throw error }
    return channel
  }
  async #connect(descriptor, url, generation) {
    const controller = new AbortController()
    this.#connectAbort = controller
    this.#channel = await this.#open(descriptor, url, generation, controller)
    this.#backoff.connected()
  }
  #rejectRequests(channel) {
    for (const request of this.#requests.values()) if (!channel || request.channel === channel) request.reject(Error(request.method === 'POST' ? 'web_remote_send_unknown' : 'web_remote_offline'))
  }
  #lost(controller, generation) {
    // A socket that never opened is reported by the failed connect itself.
    if (this.#connectAbort !== controller || !this.#channel) return
    // A wake race is running for this socket: the relay closes it as soon as the
    // replacement authenticates, and the race decides what happens next.
    if (this.#wakeController === controller) { this.#diedDuringWake = true; return }
    this.#channel = null
    this.#rejectRequests()
    if (generation === this.#generation) { this.#emit('offline'); this.#scheduleReconnect(generation) }
  }
  /** Retries a paired browser's link with jittered backoff (1 s .. 5 min). */
  #scheduleReconnect(generation) {
    clearTimeout(this.#retryTimer)
    if (this.#disposed || generation !== this.#generation || !this.#descriptor?.webCredentials) return
    this.#retryTimer = setTimeout(() => { void this.#autoReconnect(generation) }, this.#backoff.next())
    this.#retryTimer?.unref?.()
  }
  async #autoReconnect(generation) {
    if (this.#disposed || generation !== this.#generation || !this.#descriptor?.webCredentials) return
    try { await this.reconnect() } catch { if (generation === this.#generation && this.#descriptor?.webCredentials && !this.#channel) this.#scheduleReconnect(generation) }
  }
  /** Wake: probe the current link; after >=10 s of silence also open a
   * replacement 150 ms later and keep whichever answers first. Offline: retry now. */
  wake() {
    if (this.#disposed || !this.#descriptor?.webCredentials) return Promise.resolve()
    if (this.#waking) return this.#waking
    const generation = this.#generation, channel = this.#channel, controller = this.#connectAbort
    if (!channel) { if (this.#state.status === 'connecting') return Promise.resolve(); clearTimeout(this.#retryTimer); return this.#autoReconnect(generation) }
    const replacement = new AbortController(), idleMs = Date.now() - (Number(channel.lastActivityAt?.()) || 0)
    this.#wakeController = controller; this.#diedDuringWake = false
    const current = () => generation === this.#generation && this.#connectAbort === controller && this.#channel === channel
    this.#waking = raceReconnect({ idleMs, probe: () => typeof channel.probe === 'function' ? channel.probe() : Promise.resolve(true),
      replace: signal => { signal.addEventListener('abort', () => replacement.abort(), { once: true }); return this.#open(this.#descriptor, this.#room.url, generation, replacement) } })
      .then(result => {
        this.#wakeController = null
        if (!current()) { if (result.winner === 'replacement') result.channel.close(); return }
        if (result.winner === 'existing') { if (this.#diedDuringWake) this.#lost(controller, generation); return }
        this.#connectAbort = replacement; this.#channel = result.channel; this.#backoff.connected()
        this.#rejectRequests(channel); controller?.abort(); channel.close()
        if (this.#state.status !== 'connected') this.#emit('connected')
      }, () => { this.#wakeController = null; if (current()) { this.#closeChannel(); this.#emit('offline'); this.#scheduleReconnect(generation) } })
      .finally(() => { this.#waking = null; this.#wakeController = null; this.#diedDuringWake = false })
    return this.#waking
  }
  #receive(packet) {
    const pending = this.#requests.get(packet?.requestId)
    if (!pending) return
    try {
      if (!Number.isInteger(packet.status) || packet.status < 100 || packet.status > 599 || packet.contentType !== 'application/json') fail('response_invalid')
      pending.resolve({ status: packet.status, body: decode(packet.bodyBase64) })
    } catch { pending.reject(Error('web_remote_response_invalid')) }
  }
  async #send(method, path, body, { signal, control = false, anonymous = false } = {}) {
    const generation = this.#generation, channel = this.#channel
    this.#live(generation); signal?.throwIfAborted()
    if (!channel || !this.#keys || !this.#sessionId) fail('offline')
    if (this.#requests.size >= 2) fail('rate_limited')
    const credentials = await this.#auth.credentials()
    this.#live(generation); signal?.throwIfAborted()
    if (this.#channel !== channel) fail('offline')
    if (credentials.sessionId !== this.#accountSessionId) { this.#clear(); this.#emit('revoked'); fail('access_ended') }
    const requestId = crypto.randomUUID()
    const signed = { sessionId: this.#sessionId, accountSessionId: credentials.sessionId, requestId, method, path, body: body ?? null, timestamp: Date.now() }
    const signature = await signWebRemoteRequest(this.#keys.signing.privateKey, signed)
    this.#live(generation); signal?.throwIfAborted()
    // A second caller may have reached capacity while credentials/signing awaited.
    if (this.#requests.size >= 2) fail('rate_limited')
    const packet = { requestId, method: 'POST', path: '/web-remote', deviceHeaders: { 'x-codevalanche-device-id': this.#descriptor.deviceId },
      bodyBase64: encode(anonymous ? { signed, signature } : { token: credentials.token, signed, signature }) }
    const result = await new Promise((resolve, reject) => {
      let settled = false
      const finish = callback => value => {
        if (settled) return
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', cancel); this.#requests.delete(requestId); callback(value)
      }
      const cancel = () => {
        void channel.cancel(requestId).catch(() => {})
        finish(reject)(Error(method === 'POST' && !control ? 'web_remote_send_unknown' : 'web_remote_request_cancelled'))
      }
      const timer = setTimeout(cancel, 20_000)
      this.#requests.set(requestId, { resolve: finish(resolve), reject: finish(reject), method: control ? 'GET' : method, channel })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) { cancel(); return }
      void channel.send(packet, { signal }).catch(() => finish(reject)(Error(method === 'POST' && !control ? 'web_remote_send_unknown' : 'web_remote_offline')))
    })
    this.#live(generation)
    if (result.status === 401) { this.#clear(); this.#emit('revoked'); fail('access_ended') }
    if (result.status === 429) fail('rate_limited')
    return result
  }
  async pair(code) {
    this.#clear()
    const generation = this.#generation
    this.#emit('pairing')
    try {
      const credentials = await this.#auth.credentials()
      this.#live(generation)
      const lane = await deriveWebRemotePairing(code, credentials.userId)
      this.#live(generation)
      const keys = await this.#store.loadOrCreate()
      this.#live(generation)
      this.#keys = keys; this.#accountSessionId = credentials.sessionId; this.#sessionId = WEB_REMOTE_PAIRING_DEVICE
      this.#room = { roomId: lane.roomId, url: webRemotePairingUrl(this.#relay, lane.roomId) }
      this.#descriptor = lane.device
      // A wrong or expired code leads to a room no PC is in: the relay refuses it.
      try { await this.#connect(this.#descriptor, this.#room.url, generation) } catch (error) { this.#live(generation); throw Error('web_remote_code_invalid', { cause: error }) }
      const publicKeys = await publicWebRemoteKeys(keys), clientFingerprint = await fingerprintWebRemoteKeys(publicKeys)
      const nonce = createWebRemoteNonce(), commitment = await webRemoteCommitment(clientFingerprint, nonce)
      const offer = await this.#send('POST', '/web-remote/pair', { keys: publicKeys, commitment, ...labels() }, { control: true, anonymous: true })
      if (offer.status !== 200 || !exact(offer.body, ['desktopKeys', 'desktopNonce']) || typeof offer.body.desktopNonce !== 'string' || !/^[a-f0-9]{64}$/.test(offer.body.desktopNonce)) fail('pairing_invalid')
      const desktopKeys = validateWebRemotePublicKeys(offer.body.desktopKeys), desktopFingerprint = await fingerprintWebRemoteKeys(desktopKeys)
      const response = await this.#send('POST', '/web-remote/reveal', { nonce }, { control: true, anonymous: true })
      const pending = response.body, attestation = pending?.attestation
      if (response.status !== 202 || !exact(pending, ['state', 'requestId', 'code', 'expiresAt', 'attestation', 'desktopSignature']) || pending.state !== 'matching' || !id(pending.requestId)
        || !/^\d{6}$/.test(pending.code) || !await verifyWebRemoteRequest(desktopKeys, attestation, pending.desktopSignature)
        || attestation.sessionId !== WEB_REMOTE_PAIRING_DEVICE || attestation.accountSessionId !== credentials.sessionId || attestation.requestId !== pending.requestId
        || attestation.method !== 'POST' || attestation.path !== '/web-remote/pair-result' || Math.abs(Date.now() - attestation.timestamp) >= 30_000
        || !exact(attestation.body, ['clientFingerprint', 'roomId', 'url', 'code', 'expiresAt']) || attestation.body.clientFingerprint !== clientFingerprint
        || attestation.body.code !== pending.code || attestation.body.expiresAt !== pending.expiresAt) fail('pairing_invalid')
      const web = webRoom(attestation.body, this.#relay)
      // Computed here, not taken from the PC: it is what the user compares.
      const matchingCode = await webRemoteMatchingCode({ pairRoomId: lane.roomId, roomId: web.roomId, desktopFingerprint, clientFingerprint, desktopNonce: offer.body.desktopNonce, browserNonce: nonce })
      if (matchingCode !== pending.code) fail('pairing_invalid')
      this.#live(generation)
      this.#web = { ...web, desktopKeys }
      this.#sessionId = pending.requestId
      this.#matchingCode = matchingCode
      this.#emit('matching', { matchingCode })
    } catch (error) {
      if (generation === this.#generation) {
        const reason = error?.message === 'web_remote_pairing_expired' ? 'expired' : 'error'
        this.#clear(); this.#emit(reason, { error: ['web_remote_code_invalid', 'web_remote_rate_limited'].includes(error?.message) ? error.message : 'web_remote_unavailable' })
      }
      throw error
    }
  }
  /** The user confirmed that both screens show the same code. */
  async confirmPairing() {
    if (this.#state.status !== 'matching') fail('request_invalid')
    const generation = this.#generation
    try {
      const response = await this.#send('POST', '/web-remote/confirm', { pendingId: this.#sessionId }, { control: true })
      this.#live(generation)
      if (response.status !== 202 || response.body?.state !== 'pending' || response.body.requestId !== this.#sessionId || response.body.code !== this.#matchingCode) fail('pairing_invalid')
      this.#confirmed = true
      this.#emit('waiting', { matchingCode: this.#matchingCode })
      this.#schedulePoll(generation)
    } catch (error) { if (generation === this.#generation && this.#state.status !== 'revoked') { this.#clear(); this.#emit('error', { error: 'web_remote_unavailable' }) } throw error }
  }
  #schedulePoll(generation, delay = 500) {
    clearTimeout(this.#pollTimer)
    this.#pollTimer = setTimeout(() => { void this.#poll(generation) }, delay)
    this.#pollTimer.unref?.()
  }
  async #poll(generation) {
    if (generation !== this.#generation || this.#disposed) return
    try {
      if (Date.now() >= this.#web.expiresAt) { this.#clear(); this.#emit('expired'); return }
      const response = await this.#send('POST', '/web-remote/poll', { pendingId: this.#sessionId }, { control: true })
      this.#live(generation)
      if (response.body?.requestId !== this.#sessionId || !['pending', 'approved'].includes(response.body?.state) || response.body.code !== this.#matchingCode) fail('pairing_invalid')
      if (response.body.state !== 'approved') { this.#schedulePoll(generation, 3000); return }
      this.#emit('connecting')
      const descriptor = { roomId: this.#web.roomId, deviceId: this.#sessionId, epoch: 1, keyKind: 'device' }
      descriptor.webCredentials = await deriveWebRemoteCredentials(this.#keys.exchange, this.#web.desktopKeys, descriptor)
      this.#live(generation)
      this.#closeChannel(); this.#descriptor = descriptor; this.#room = { roomId: this.#web.roomId, url: this.#web.url }
      await this.#connect(descriptor, this.#room.url, generation)
      const read = await this.#send('GET', '/companion/options', null)
      if (read.status !== 200) fail('offline')
      this.#live(generation); this.#emit('connected')
    } catch (error) { if (generation === this.#generation && this.#state.status !== 'revoked') this.#emit('offline', { error: error?.message ?? 'web_remote_offline' }) }
  }
  async cancelPairing() {
    clearTimeout(this.#pollTimer)
    try { if (['matching', 'waiting'].includes(this.#state.status) && this.#channel) await this.#send('POST', '/web-remote/cancel-pairing', { pendingId: this.#sessionId }, { control: true, anonymous: true }) }
    finally { this.#clear(); this.#emit('unpaired') }
  }
  async request({ method, path, body, signal } = {}) {
    if (this.#state.status !== 'connected' || !['GET', 'POST'].includes(method) || typeof path !== 'string' || !path.startsWith('/') || path.startsWith('/web-remote/')) fail('request_invalid')
    return this.#send(method, path, body, { signal })
  }
  async reconnect() {
    if (!this.#descriptor) fail('access_ended')
    clearTimeout(this.#retryTimer)
    const generation = this.#generation
    if (!this.#descriptor.webCredentials) {
      // Still in the pairing room: resume the step the user was on.
      this.#closeChannel(); await this.#connect(this.#descriptor, this.#room.url, generation)
      if (this.#sessionId === WEB_REMOTE_PAIRING_DEVICE) fail('access_ended')
      this.#emit(this.#confirmed ? 'waiting' : 'matching', { matchingCode: this.#matchingCode })
      if (this.#confirmed) this.#schedulePoll(generation)
      return
    }
    this.#emit('connecting')
    try {
      this.#closeChannel(); await this.#connect(this.#descriptor, this.#room.url, generation)
      const result = await this.#send('GET', '/companion/options', null)
      if (result.status !== 200) fail('offline')
      this.#emit('connected')
    } catch (error) { if (generation === this.#generation) this.#emit('offline'); throw error }
  }
  async activity() {
    if (this.#state.status !== 'connected' || Date.now() - this.#lastActivity < 30_000) return
    this.#lastActivity = Date.now()
    await this.#send('POST', '/web-remote/activity', {}, { control: true })
  }
  /** Ends this browser's PC access only; other browsers stay connected. */
  async logout() {
    try { if (this.#channel && this.#descriptor?.webCredentials) await this.#send('POST', '/web-remote/logout', {}, { control: true }) }
    finally { this.#clear(); this.#emit('unpaired') }
  }
  dispose() { this.#clear(); this.#disposed = true; this.#listeners.clear(); this.#unwatch() }
}
