const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const fail = (code = 'web_remote_auth_failed') => { throw Error(code) }
const secret = value => typeof value === 'string' && value.length > 0 && value.length <= 12_000 && !/\s/.test(value)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
function challengeId(response) {
  if (typeof response?.id !== 'string' || !/^[\w-]{1,128}$/.test(response.id)) fail()
  return response.id
}
function claims(token) {
  if (!secret(token) || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) fail()
  const encoded = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(encoded), char => char.charCodeAt(0))))
  if (!object(parsed)) fail()
  return parsed
}
function origin(value, viewer = false) {
  const url = new URL(value)
  if (typeof value !== 'string' || value !== url.origin && value !== url.origin + '/' || url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || url.protocol !== 'https:' && !(viewer && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) fail()
  return url.origin
}

/** Browser credentials stay in memory. Decoded JWT fields describe UI/proof
 * metadata only: the PC/account authority verifies every transport token. */
export class WebRemoteAccountAuth {
  #origin; #viewer; #key; #store; #fetch; #crypto; #now
  #session = null; #factor = null; #generation = 0; #disposed = false
  #controllers = new Set(); #refresh = null; #storageTail = Promise.resolve()
  constructor({ accountOrigin, publishableKey, viewerOrigin, keyStore, fetchImplementation = globalThis.fetch, cryptoProvider = globalThis.crypto, now = Date.now } = {}) {
    try {
      this.#origin = origin(accountOrigin); this.#viewer = origin(viewerOrigin, true)
      if (typeof publishableKey !== 'string' || publishableKey.length > 4096 || /\s/.test(publishableKey)
        || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey) && claims(publishableKey).role !== 'anon'
        || typeof fetchImplementation !== 'function' || typeof now !== 'function' || !cryptoProvider?.subtle || !cryptoProvider?.getRandomValues
        || !['saveOAuthAttempt', 'takeOAuthAttempt', 'forgetKeys'].every(name => typeof keyStore?.[name] === 'function')) fail()
      this.#key = publishableKey; this.#store = keyStore; this.#fetch = (input, options) => fetchImplementation(input, options); this.#crypto = cryptoProvider; this.#now = now
    } catch { fail('web_remote_auth_configuration') }
  }
  get state() { return this.#session ? this.#factor ? { status: 'mfa', factorType: this.#factor.type } : { status: 'ready' } : { status: 'signed-out' } }
  #guard(generation) { if (this.#disposed || generation !== this.#generation) fail() }
  #clear() { this.#session = null; this.#factor = null; this.#refresh = null }
  #begin(clear = true) {
    if (this.#disposed) fail()
    this.#generation++
    for (const controller of this.#controllers) controller.abort()
    this.#controllers.clear()
    if (clear) this.#clear()
    return this.#generation
  }
  #storage(operation) {
    const result = this.#storageTail.then(operation)
    this.#storageTail = result.catch(() => {})
    return result
  }
  async #request(path, body, token, generation) {
    this.#guard(generation)
    const controller = new AbortController()
    this.#controllers.add(controller)
    let reader, aborted
    const timeout = setTimeout(() => controller.abort(), 5_000)
    const cancellation = new Promise((_, reject) => {
      aborted = () => { void reader?.cancel().catch(() => {}); reject(Error('web_remote_auth_failed')) }
      controller.signal.addEventListener('abort', aborted, { once: true })
    })
    try {
      const request = (async () => {
        const response = await this.#fetch(this.#origin + path, {
          method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', apikey: this.#key, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        this.#guard(generation)
        if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') || Number(response.headers.get('content-length')) > 65_536) fail()
        reader = response.body?.getReader()
        if (!reader) fail()
        const chunks = []; let size = 0
        try {
          while (true) {
            const { value, done } = await reader.read()
            this.#guard(generation)
            if (done) break
            size += value.byteLength
            if (size > 65_536) { void reader.cancel().catch(() => {}); fail() }
            chunks.push(value)
          }
        } finally { reader.releaseLock() }
        const bytes = new Uint8Array(size); let offset = 0
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
        const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        if (!object(result)) fail()
        return result
      })()
      return await Promise.race([request, cancellation])
    } catch { fail() } finally {
      clearTimeout(timeout); controller.signal.removeEventListener('abort', aborted); this.#controllers.delete(controller)
    }
  }
  async #adopt(data, generation, requireMfa = false) {
    this.#guard(generation)
    const metadata = claims(data?.access_token), now = this.#now()
    if (!secret(data.refresh_token) || data.token_type?.toLowerCase() !== 'bearer' || !UUID.test(metadata.sub) || !UUID.test(metadata.session_id)
      || !Number.isSafeInteger(metadata.exp) || !Number.isSafeInteger(metadata.exp * 1000) || metadata.exp * 1000 <= now
      || !['aal1', 'aal2'].includes(metadata.aal ?? 'aal1') || requireMfa && metadata.aal !== 'aal2') fail()
    let expiresAt = metadata.exp * 1000
    if (data.expires_in !== undefined) {
      if (!Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) fail()
      expiresAt = Math.min(expiresAt, now + data.expires_in * 1000)
    }
    const user = await this.#request('/auth/v1/user', undefined, data.access_token, generation)
    if (user.id !== metadata.sub || user.factors !== undefined && !Array.isArray(user.factors)) fail()
    const factors = user.factors ?? []
    if (factors.some(item => !object(item) || !['verified', 'unverified'].includes(item.status)
      || item.status === 'verified' && (!['totp', 'phone'].includes(item.factor_type) || !UUID.test(item.id)))) fail()
    const verified = factors.filter(item => item.status === 'verified')
    const factor = verified.find(item => item.factor_type === 'totp') ?? verified[0]
    const pendingFactor = factor && metadata.aal !== 'aal2' ? { id: factor.id, type: factor.factor_type } : null
    if (pendingFactor?.type === 'phone') {
      const response = await this.#request('/auth/v1/factors/' + pendingFactor.id + '/challenge', { channel: 'sms' }, data.access_token, generation)
      pendingFactor.challengeId = challengeId(response)
    }
    this.#guard(generation)
    this.#session = { token: data.access_token, refreshToken: data.refresh_token, sessionId: metadata.session_id, userId: metadata.sub, expiresAt }
    this.#factor = pendingFactor
  }
  async signIn(email, password) {
    let generation
    try {
      generation = this.#begin()
      if (typeof email !== 'string' || !email.trim() || email.length > 320 || typeof password !== 'string' || !password || password.length > 4096) fail()
      await this.#storage(() => this.#store.takeOAuthAttempt())
      this.#guard(generation)
      await this.#adopt(await this.#request('/auth/v1/token?grant_type=password', { email: email.trim(), password }, null, generation), generation)
    } catch { if (generation === this.#generation) this.#clear(); fail() }
  }
  async verifyMfa(code) {
    try {
      if (!this.#session || !this.#factor || typeof code !== 'string' || !/^\d{6,10}$/.test(code)) fail()
      const session = this.#session, factor = this.#factor, generation = this.#begin(false)
      const path = '/auth/v1/factors/' + factor.id
      const id = factor.type === 'phone' ? challengeId({ id: factor.challengeId }) : challengeId(await this.#request(path + '/challenge', {}, session.token, generation))
      await this.#adopt(await this.#request(path + '/verify', { challenge_id: id, code }, session.token, generation), generation, true)
    } catch { fail() }
  }
  async credentials() {
    const generation = this.#generation
    this.#guard(generation)
    if (!this.#session || this.#factor) fail('web_remote_auth_required')
    if (this.#session.expiresAt <= this.#now() + 30_000) {
      if (!this.#refresh) {
        const refreshToken = this.#session.refreshToken
        this.#refresh = (async () => {
          try { await this.#adopt(await this.#request('/auth/v1/token?grant_type=refresh_token', { refresh_token: refreshToken }, null, generation), generation) }
          catch { if (generation === this.#generation) this.#clear(); fail() }
          finally { if (generation === this.#generation) this.#refresh = null }
        })()
      }
      await this.#refresh
    }
    this.#guard(generation)
    if (!this.#session || this.#factor) fail('web_remote_auth_required')
    // userId only salts the pairing-code derivation; the PC checks the account.
    return { token: this.#session.token, sessionId: this.#session.sessionId, userId: this.#session.userId }
  }
  async beginGoogleRedirect() {
    try {
      const generation = this.#begin()
      const random = () => base64url(this.#crypto.getRandomValues(new Uint8Array(32)))
      const verifier = random(), state = random()
      const challenge = base64url(new Uint8Array(await this.#crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
      this.#guard(generation)
      const redirectUri = this.#viewer + '/oauth/callback?state=' + state
      await this.#storage(() => { this.#guard(generation); return this.#store.saveOAuthAttempt({ verifier, state, redirectUri, expiresAt: this.#now() + 300_000 }) })
      this.#guard(generation)
      const url = new URL(this.#origin + '/auth/v1/authorize')
      url.search = new URLSearchParams({ provider: 'google', redirect_to: redirectUri, code_challenge: challenge, code_challenge_method: 's256' }).toString()
      return url.href
    } catch { fail() }
  }
  async completeOAuthCallback(callbackUrl) {
    let generation
    try {
      generation = this.#begin()
      const attempt = await this.#storage(() => this.#store.takeOAuthAttempt())
      this.#guard(generation)
      const url = new URL(callbackUrl)
      if (!attempt || url.origin !== this.#viewer || url.pathname !== '/oauth/callback' || url.username || url.password || url.hash
        || url.searchParams.size !== 2 || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1
        || !/^[\w-]{43,128}$/.test(attempt.state) || url.searchParams.get('state') !== attempt.state
        || !/^[A-Za-z0-9._~-]{43,128}$/.test(attempt.verifier) || !/^[\w-]{1,4096}$/.test(url.searchParams.get('code') ?? '')
        || attempt.redirectUri !== this.#viewer + '/oauth/callback?state=' + attempt.state
        || !Number.isSafeInteger(attempt.expiresAt) || attempt.expiresAt <= this.#now() || attempt.expiresAt > this.#now() + 300_000) fail()
      await this.#adopt(await this.#request('/auth/v1/token?grant_type=pkce', { auth_code: url.searchParams.get('code'), code_verifier: attempt.verifier }, null, generation), generation)
    } catch { if (generation === this.#generation) this.#clear(); fail() }
  }
  /** Ends this browser's account session only. The desktop app and phones
   * signed in to the same account stay signed in. */
  async signOut() {
    const session = this.#session
    const generation = this.#disposed ? this.#generation : this.#begin()
    const clearing = this.#storage(() => this.#store.forgetKeys()).then(() => true, () => false)
    let confirmed = Boolean(session)
    if (session) {
      try { if ((await this.#request('/functions/v1/codevalanche-account', { action: 'sign-out-current' }, session.token, generation)).ok !== true) confirmed = false }
      catch { confirmed = false }
    }
    if (!await clearing || !confirmed) fail('web_remote_sign_out_unconfirmed')
  }
  dispose() {
    this.#disposed = true; this.#generation++
    for (const controller of this.#controllers) controller.abort()
    this.#controllers.clear(); this.#clear()
  }
}
