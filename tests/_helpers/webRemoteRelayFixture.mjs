import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { CompanionRoom } from '../../cloudflare/companion/worker.mjs'
import { CompanionEncryptedTransport } from '../../cloudflare/companion/transport.mjs'
import { createWebRemoteService } from '../../desktop/bridge/webRemoteService.mjs'
import { createWebRemoteKeys } from '../../web-remote/keys.mjs'

export const turn = () => new Promise(resolve => setImmediate(resolve))
export async function until(predicate, timeout = 3_000) {
  const deadline = Date.now() + timeout
  while (!predicate()) { if (Date.now() >= deadline) throw Error('fixture_timeout'); await turn() }
}
export async function webRemoteRelayFixture(t, { transformResponse = value => value } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'web-remote-client-'))
  const wire = [], writes = [], rooms = new Map(), databases = []
  // One Durable Object per room, as on Cloudflare: own storage, own sockets.
  function relayRoom(roomId) {
    if (rooms.has(roomId)) return rooms.get(roomId)
    const db = new DatabaseSync(':memory:'), sockets = []
    databases.push(db)
    const ctx = {
      storage: { sql: { exec(sql, ...args) { const rows = db.prepare(sql).all(...args); return { toArray: () => rows } } },
        transactionSync(fn) { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result } catch (error) { db.exec('ROLLBACK'); throw error } },
        getAlarm: async () => null, setAlarm: async () => {} },
      getWebSockets: () => sockets.filter(socket => socket.readyState === 1), waitUntil: promise => promise.catch(() => {}), setWebSocketAutoResponse() {},
    }
    const entry = { room: new CompanionRoom(ctx, { ALLOWED_ORIGINS: 'http://127.0.0.1:3434' }), sockets }
    rooms.set(roomId, entry)
    return entry
  }
  class Socket extends EventTarget {
    readyState = 0
    constructor(url) {
      super()
      const roomId = new URL(url).pathname.split('/').at(-1)
      let attachment = { role: 'pending', deadline: Date.now() + 10_000, room: { kind: 'derived', roomId } }
      this.server = { readyState: 1, serializeAttachment: value => { attachment = structuredClone(value) }, deserializeAttachment: () => structuredClone(attachment),
        send: value => { wire.push(value); queueMicrotask(() => { if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: value })) }) }, close: () => this.close() }
      const entry = relayRoom(roomId)
      entry.sockets.push(this.server)
      this.room = entry.room
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')) })
    }
    send(value) {
      wire.push(value)
      if (this.readyState !== 1) throw Error('fixture_closed')
      if (value === 'ping') return queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: 'pong' })))
      void this.room.webSocketMessage(this.server, value)
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.server.readyState = 3; queueMicrotask(() => this.dispatchEvent(new Event('close'))) }
  }
  let cancelCount = 0, blockAuth = false, releaseAuth = null, authEntered = false
  class ObservedTransport extends CompanionEncryptedTransport {
    async connect(callbacks = {}) {
      const channel = await super.connect({ ...callbacks, onCancel: id => { ++cancelCount; callbacks.onCancel?.(id) } })
      return { ...channel, send: (packet, options) => channel.send(transformResponse(packet), options) }
    }
  }
  const service = createWebRemoteService({ privateRoot: directory, readBuildGate: () => true, readOwner: () => 'owner',
    verifyAccount: async () => {
      if (blockAuth) { authEntered = true; await new Promise(resolve => { releaseAuth = resolve }) }
      return { userId: 'owner', sessionId: 'account-session', aal: 'aal2', mfaRequired: true, expiresAt: Date.now() + 60_000 }
    },
    relayConfig: { url: 'wss://relay.invalid/v1/companion-relay/phone-room', roomId: 'phone-room', hostToken: 'h'.repeat(43) },
    EncryptedTransport: ObservedTransport, WebSocketImpl: Socket,
    dispatch: async route => { if (route.method === 'POST') writes.push(route); return { status: 200, text: JSON.stringify({ ok: true, message: 'Private agent reply from the PC', conversations: [] }) } },
  })
  const keys = await createWebRemoteKeys(), counters = new Map()
  const keyStore = { loadOrCreate: async () => keys, replayStore: {
    load: (...identity) => counters.get(JSON.stringify(identity)) ?? 0,
    save: (...input) => { const sequence = input.pop(), key = JSON.stringify(input); if (sequence <= (counters.get(key) ?? 0)) throw Error('fixture_replay'); counters.set(key, sequence) },
  } }
  const auth = { credentials: async () => ({ token: 'Private account token never visible to relay', sessionId: 'account-session', userId: 'owner' }) }
  await service.enable()
  t.after(async () => { releaseAuth?.(); service.disable(); await turn(); for (const db of databases) db.close(); assertOwned(directory); await rm(directory, { recursive: true, force: true }) })
  return { service, auth, keyStore, Socket, wire, writes, rooms,
    config: { relayOrigin: 'https://relay.invalid' },
    holdAuth() { blockAuth = true }, get authEntered() { return authEntered }, releaseAuth() { blockAuth = false; releaseAuth?.() }, get cancelCount() { return cancelCount },
  }
}
function assertOwned(directory) { if (dirname(resolve(directory)) !== resolve(tmpdir())) throw Error('fixture_path_not_owned') }
