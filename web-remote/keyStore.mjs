import { createWebRemoteKeys, publicWebRemoteKeys } from './keys.mjs'
import { id } from '../cloudflare/companion/crypto.mjs'

const refuse = () => { throw Error('web_remote_storage_failed') }
const operation = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(Error('web_remote_storage_failed'))
})
function validPair(pair, algorithm, usage) {
  return pair?.privateKey instanceof CryptoKey && pair.publicKey instanceof CryptoKey
    && pair.privateKey.type === 'private' && pair.privateKey.extractable === false
    && pair.privateKey.algorithm.name === algorithm && pair.privateKey.algorithm.namedCurve === 'P-256'
    && pair.privateKey.usages.includes(usage) && pair.publicKey.type === 'public'
    && pair.publicKey.algorithm.name === algorithm && pair.publicKey.algorithm.namedCurve === 'P-256'
}
function validate(keys) {
  if (!keys || !validPair(keys.signing, 'ECDSA', 'sign') || !validPair(keys.exchange, 'ECDH', 'deriveBits')) refuse()
  return keys
}
const oauthAad = new TextEncoder().encode('Codevalanche web remote OAuth attempt v1')
function validateOAuth(attempt) {
  if (!attempt || Object.keys(attempt).sort().join(',') !== 'expiresAt,redirectUri,state,verifier'
    || typeof attempt.verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(attempt.verifier)
    || typeof attempt.state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(attempt.state)
    || !Number.isSafeInteger(attempt.expiresAt) || attempt.expiresAt <= Date.now() || attempt.expiresAt > Date.now() + 300_000) refuse()
  const redirect = new URL(attempt.redirectUri)
  if (redirect.origin !== globalThis.location?.origin || redirect.pathname !== '/oauth/callback' || redirect.hash || redirect.username || redirect.password
    || [...redirect.searchParams.keys()].join(',') !== 'state' || redirect.searchParams.get('state') !== attempt.state) refuse()
  return attempt
}
function validWrappingKey(key) {
  return key instanceof CryptoKey && key.type === 'secret' && key.extractable === false && key.algorithm.name === 'AES-GCM'
    && key.algorithm.length === 256 && key.usages.includes('encrypt') && key.usages.includes('decrypt')
}

/** Same-origin key custody. No plaintext private bytes or access tokens exist in
 * these rows. IDB failure refuses access. No localStorage or volatile fallback.
 * Forget is local erasure; server-side Revoke remains a separate operation. */
export class WebRemoteKeyStore {
  #factory
  #provider
  #name
  #database = null
  #closed = false
  readonlyReplayStore
  constructor({ indexedDB = globalThis.indexedDB, cryptoProvider = globalThis.crypto, databaseName = 'codevalanche-web-remote-keys-v1' } = {}) {
    if (!indexedDB || !cryptoProvider?.subtle) refuse()
    this.#factory = indexedDB
    this.#provider = cryptoProvider
    this.#name = databaseName
    this.readonlyReplayStore = Object.freeze({
      load: (room, device, epoch, direction) => this.#counter(room, device, epoch, direction),
      save: (room, device, epoch, direction, sequence) => this.#counter(room, device, epoch, direction, sequence).then(() => {}),
    })
  }
  get replayStore() { return this.readonlyReplayStore }
  #open() {
    if (this.#closed) return Promise.reject(Error('web_remote_storage_closed'))
    this.#database ??= new Promise((resolve, reject) => {
      const request = this.#factory.open(this.#name, 1)
      request.onupgradeneeded = () => { request.result.createObjectStore('identity'); request.result.createObjectStore('replay') }
      request.onblocked = request.onerror = () => reject(Error('web_remote_storage_failed'))
      request.onsuccess = () => {
        const db = request.result
        if (this.#closed) { db.close(); reject(Error('web_remote_storage_closed')); return }
        db.onversionchange = () => { this.#closed = true; db.close() }
        resolve(db)
      }
    })
    return this.#database
  }
  async #transaction(store, mode, action) {
    const db = await this.#open()
    if (this.#closed) refuse()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined)
      let value, error
      transaction.oncomplete = () => resolve(value)
      transaction.onabort = transaction.onerror = () => reject(error ?? Error('web_remote_storage_failed'))
      Promise.resolve().then(() => action(transaction.objectStore(store))).then(result => { value = result }, failure => {
        error = failure
        try { transaction.abort() } catch { reject(failure) }
      })
    })
  }
  async loadOrCreate() {
    const stored = await this.#transaction('identity', 'readonly', store => operation(store.get('keys')))
    if (stored !== undefined) return validate(stored)
    const generated = validate(await createWebRemoteKeys(this.#provider))
    // Validate WebCrypto public serialization before committing anything.
    await publicWebRemoteKeys(generated, this.#provider)
    return this.#transaction('identity', 'readwrite', async store => {
      const winner = await operation(store.get('keys'))
      if (winner !== undefined) return validate(winner)
      await operation(store.put(generated, 'keys'))
      return generated
    })
  }
  async #counter(room, device, epoch, direction, sequence) {
    if (!id(room) || !id(device) || !Number.isSafeInteger(epoch) || epoch < 1 || !['phone_to_desktop', 'desktop_to_phone'].includes(direction)
      || sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence < 1)) refuse()
    const key = JSON.stringify([room, device, epoch, direction])
    return this.#transaction('replay', sequence === undefined ? 'readonly' : 'readwrite', async store => {
      const value = await operation(store.get(key))
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) refuse()
      const previous = value ?? 0
      if (sequence === undefined) return previous
      if (sequence <= previous) throw Error('web_remote_replay_rejected')
      await operation(store.put(sequence, key))
      return sequence
    })
  }
  async #oauthKey() {
    const existing = await this.#transaction('identity', 'readonly', store => operation(store.get('oauth-wrapping-key')))
    if (existing !== undefined) { if (!validWrappingKey(existing)) refuse(); return existing }
    const generated = await this.#provider.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    return this.#transaction('identity', 'readwrite', async store => {
      const winner = await operation(store.get('oauth-wrapping-key'))
      if (winner !== undefined) { if (!validWrappingKey(winner)) refuse(); return winner }
      await operation(store.put(generated, 'oauth-wrapping-key'))
      return generated
    })
  }
  async saveOAuthAttempt(input) {
    const attempt = { ...validateOAuth(input) }
    const generation = await this.#transaction('identity', 'readonly', async store => (await operation(store.get('logout-generation'))) ?? 0)
    if (!Number.isSafeInteger(generation) || generation < 0) refuse()
    const key = await this.#oauthKey()
    const nonce = this.#provider.getRandomValues(new Uint8Array(12))
    const ciphertext = await this.#provider.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: oauthAad, tagLength: 128 }, key, new TextEncoder().encode(JSON.stringify(attempt)))
    await this.#transaction('identity', 'readwrite', async store => {
      if (((await operation(store.get('logout-generation'))) ?? 0) !== generation) refuse()
      await operation(store.put({ version: 1, generation, nonce, ciphertext }, 'oauth-attempt'))
    })
  }
  async takeOAuthAttempt() {
    const captured = await this.#transaction('identity', 'readwrite', async store => {
      const row = await operation(store.get('oauth-attempt'))
      if (row === undefined) return null
      await operation(store.delete('oauth-attempt'))
      return { row, key: await operation(store.get('oauth-wrapping-key')), generation: (await operation(store.get('logout-generation'))) ?? 0 }
    })
    if (!captured) return null
    const { row, key, generation } = captured
    if (row.version !== 1 || row.generation !== generation || !validWrappingKey(key)
      || !(row.nonce instanceof Uint8Array) || row.nonce.length !== 12 || !(row.ciphertext instanceof ArrayBuffer) || row.ciphertext.byteLength > 8192) refuse()
    const plaintext = await this.#provider.subtle.decrypt({ name: 'AES-GCM', iv: row.nonce, additionalData: oauthAad, tagLength: 128 }, key, row.ciphertext)
    const current = await this.#transaction('identity', 'readonly', async store => (await operation(store.get('logout-generation'))) ?? 0)
    if (current !== generation) refuse()
    return validateOAuth(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)))
  }
  async forgetKeys() {
    await this.#transaction('identity', 'readwrite', async store => {
      const generation = (await operation(store.get('logout-generation'))) ?? 0
      if (!Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER) refuse()
      await operation(store.put(generation + 1, 'logout-generation'))
      for (const key of ['keys', 'oauth-attempt', 'oauth-wrapping-key']) await operation(store.delete(key))
    })
  }
  close() {
    this.#closed = true
    void this.#database?.then(db => db.close(), () => {})
  }
}
