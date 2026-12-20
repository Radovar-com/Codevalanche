import { createHmac } from 'node:crypto'
import path from 'node:path'
import { createWebRemoteAuthority } from './webRemoteAuthority.mjs'
import { createWebRemoteProtocol } from './webRemoteProtocol.mjs'
import { CompanionOutboundRelayRuntime } from './outboundRelayRuntime.mjs'
import { CompanionEncryptedTransport } from './relay/transport.mjs'
import { CompanionReplayStore } from './relay/replayStore.node.mjs'
import { deriveCompanionRelayRoomId } from '../../cloudflare/companion/room.mjs'
import { clearWebRemoteActive, markWebRemoteActive } from './webRemoteActive.mjs'

/** Outbound composition. The owning sidecar validates its existing account,
 * private profile and compiled phone feature gate before enabling this service.
 * The web room is derived from a domain-separated host credential so enabling
 * web cannot evict the existing phone's desktop WebSocket generation. */
export function createWebRemoteService({ privateRoot, readBuildGate, readOwner, verifyAccount, relayConfig, dispatch,
  EncryptedTransport = CompanionEncryptedTransport, ReplayStore = CompanionReplayStore, WebSocketImpl = globalThis.WebSocket } = {}) {
  let protocol = null, runtime = null, replay = null, channel = null, lifecycle = 0, connection = 0, watchdog = null, lane = null
  /** The short-lived pairing room for the code on screen. It never serves the
   * web room: its adapter reaches only the protocol's pairing steps. */
  function stopLane() {
    const current = lane
    lane = null
    current?.runtime.stop()
  }
  async function startLane(input) {
    stopLane()
    const transport = new EncryptedTransport({ enabled: true, roomId: input.roomId, url: input.url, hostToken: input.hostToken, replayStore: replay,
      WebSocketImpl, getDevices: () => protocol?.pairingRoom() === input.roomId ? protocol.pairingDescriptors() : [] })
    const current = { roomId: input.roomId, channel: null, runtime: null }
    current.runtime = new CompanionOutboundRelayRuntime({
      adapterFactory: () => ({ dispatch: (packet, options) => protocol ? protocol.handlePairing(packet, options) : Promise.reject(Error('web_remote_off')), close: () => {} }),
      transport: { connect: async callbacks => {
        const opened = await transport.connect({ ...callbacks, onClose: () => { if (current.channel === opened) current.channel = null; callbacks.onClose?.() } })
        if (lane !== current) { opened.close(); throw Error('web_remote_off') }
        current.channel = opened
        return opened
      } },
    })
    lane = current
    await current.runtime.start()
  }
  function stop() {
    ++lifecycle
    ++connection
    clearInterval(watchdog)
    watchdog = null
    stopLane()
    runtime?.stop()
    protocol?.close()
    runtime = protocol = channel = null
    try { replay?.close() } catch { /* Already closed during invalidation. */ }
    replay = null
    if (typeof privateRoot === 'string' && path.isAbsolute(privateRoot)) try { clearWebRemoteActive(privateRoot) } catch { /* A stale pid reads as off. */ }
  }
  const authority = createWebRemoteAuthority({
    readBuildGate, readOwner, verifyAccount,
    onInvalidate: stop,
    onRevoke: id => runtime?.deviceRevoked(id),
  })
  async function enable() {
    authority.setEnabled(true)
    const captured = lifecycle
    try {
      if (typeof privateRoot !== 'string' || !path.isAbsolute(privateRoot) || !relayConfig || typeof relayConfig.hostToken !== 'string'
        || !/^[A-Za-z0-9_-]{43}$/.test(relayConfig.hostToken)) throw Error('web_remote_configuration_required')
      const relayUrl = new URL(relayConfig.url)
      if (relayUrl.protocol !== 'wss:' || relayUrl.username || relayUrl.password || relayUrl.search || relayUrl.hash
        || relayUrl.pathname !== `/v1/companion-relay/${relayConfig.roomId}`) throw Error('web_remote_configuration_required')
      const hostToken = createHmac('sha256', relayConfig.hostToken).update('Codevalanche web remote host v1').digest('base64url')
      const roomId = await deriveCompanionRelayRoomId(hostToken)
      if (captured !== lifecycle || !authority.snapshot().enabled) throw Error('web_remote_off')
      relayUrl.pathname = `/v1/companion-relay/${roomId}`
      protocol = createWebRemoteProtocol({ authority, roomId, url: relayUrl.href, dispatch })
      replay = new ReplayStore(path.join(privateRoot, 'web-remote-counters.sqlite'))
      const transport = new EncryptedTransport({ enabled: true, roomId, url: relayUrl.href, hostToken, replayStore: replay,
        WebSocketImpl, getDevices: () => protocol?.descriptors() ?? [] })
      runtime = new CompanionOutboundRelayRuntime({
        adapterFactory: () => ({ dispatch: (packet, options) => protocol.handle(packet, options), close: () => {} }),
        transport: { connect: async callbacks => {
          const attempt = ++connection
          const opened = await transport.connect({ ...callbacks, onClose: () => {
            if (attempt === connection) channel = null
            callbacks.onClose?.()
          } })
          if (captured !== lifecycle) { opened.close(); throw Error('web_remote_off') }
          channel = opened
          return opened
        } },
      })
      await runtime.start()
      if (captured !== lifecycle) throw Error('web_remote_off')
      markWebRemoteActive(privateRoot)
      watchdog = setInterval(() => {
        authority.snapshot()
        protocol?.descriptors()
        if (lane && protocol?.pairingRoom() !== lane.roomId) stopLane()
      }, 1_000)
      watchdog.unref?.()
      return snapshot()
    } catch (error) {
      if (captured === lifecycle) authority.setEnabled(false)
      throw error
    }
  }
  function disable() { authority.setEnabled(false) }
  function snapshot() {
    const state = authority.snapshot()
    return { ...state, relay: runtime?.state.status ?? 'off' }
  }
  async function refresh() {
    if (!authority.snapshot().enabled || !channel) throw Error('web_remote_offline')
    await channel.refreshDevices()
  }
  /** Returns only what the PC shows: the code and when it expires. */
  async function openPairing() {
    if (!authority.snapshot().enabled || !protocol) throw Error('web_remote_off')
    const captured = lifecycle
    const invitation = await protocol.openPairing()
    if (captured !== lifecycle) throw Error('web_remote_off')
    await startLane(invitation.lane)
    if (captured !== lifecycle || protocol?.pairingRoom() !== invitation.lane.roomId) throw Error('web_remote_off')
    return { code: invitation.code, expiresAt: invitation.expiresAt }
  }
  async function approve(id, code) { authority.approve(id, code); await refresh() }
  function revoke(id) { authority.revoke(id) }
  function signOutAllBrowsers() {
    authority.revokeAll()
    protocol?.closePairing()
    stopLane()
    if (channel) void channel.refreshDevices().catch(() => {})
  }
  return Object.freeze({ enable, disable, snapshot, openPairing, approve, deny: revoke, revoke, signOutAllBrowsers })
}
