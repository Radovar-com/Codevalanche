import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { resolveRoute, isUpstreamRequestAllowed, isUpstreamWriteAllowed } from './policy.mjs'

export const WEB_REMOTE_IDLE_MS = 15 * 60_000
export const WEB_REMOTE_LIFETIME_MS = 8 * 60 * 60_000
export const WEB_REMOTE_PAIRING_MS = 120_000
const MAX_BROWSERS = 16
const MAX_PENDING = 3
const MAX_AUTH_CALLS = 4
const MAX_IN_FLIGHT = 2
const AUTH_TIMEOUT_MS = 5_000
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
const fail = code => { throw Error(`web_remote_${code}`) }
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 80 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)

/** A fixed window never slides on refusal and has no attacker-controlled map. */
function windowLimit(limit) {
  let start = -1, used = 0
  return time => {
    if (start < 0 || time - start >= 60_000) { start = time; used = 0 }
    if (++used > limit) fail('rate_limited')
  }
}

/** A stricter subset of phone policy. The returned body is rebuilt by phone
 * validators; neither a browser catalog operation nor raw body passes through.
 * Approval/delete/permission-mode/command-expand stay on the desktop. */
export function resolveWebRemoteRoute(method, path, body) {
  if (!['GET', 'POST'].includes(method) || typeof path !== 'string' || path.length > 4096 || !path.startsWith('/') || path.startsWith('//') || /[\\\p{Cc} #]/u.test(path)) fail('route_refused')
  const parsed = new URL(path, 'https://web-remote.invalid')
  if (parsed.pathname + parsed.search !== path) fail('route_refused')
  const resolved = resolveRoute(method, path)
  if (!resolved.ok || resolved.route.auth !== 'device-signature') fail('route_refused')
  const { route, params, upstreamPath } = resolved
  const writes = ['companion-run-start', 'companion-run-steer', 'companion-run-cancel', 'companion-question', 'companion-run-recover']
  if (method === 'GET') {
    if (body !== undefined || route.kind !== 'upstream' || !isUpstreamRequestAllowed('GET', upstreamPath)) fail('route_refused')
    return { routeId: route.id, method, path, upstreamPath, params }
  }
  if (!writes.includes(route.id) || !isUpstreamWriteAllowed('POST', upstreamPath)) fail('route_refused')
  if (body && typeof body === 'object' && Object.hasOwn(body, 'nativePermission')) fail('route_refused')
  let serialized
  try { serialized = JSON.stringify(body) } catch { fail('body_invalid') }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 256 * 1024) fail('body_invalid')
  const rebuilt = route.body(body, params)
  if (!rebuilt.ok) fail('body_invalid')
  return { routeId: route.id, method, path, upstreamPath, params, body: rebuilt.body }
}

/** Security boundary, not an HTTP/IPC endpoint. Only private desktop composition
 * receives its owner methods. verifyAccount MUST independently validate the
 * account token online (including session revocation and MFA). A decoded JWT,
 * a renderer flag, User-Agent, and relay metadata never supply these callbacks.
 *
 * Grants intentionally do not survive restart: durable key custody and the
 * native owner binding must be integrated before this boundary is activated.
 * No listener, account credential, or device secret is created here. */
export function createWebRemoteAuthority({ readBuildGate = () => false, readOwner = () => null, verifyAccount, now = Date.now, onInvalidate = () => {}, onRevoke = () => {} } = {}) {
  let enabled = false, ownerId = null, generation = 0, lastTime = 0, invitation = null, authCalls = 0
  const sessions = new Map()
  const authControllers = new Set()
  const pairingLimit = windowLimit(5)
  // Counts sign-ins only, i.e. a browser presenting its account for pairing.
  // Requests of approved browsers have their own per-browser window.
  const signInLimit = windowLimit(60)

  function invalidate() {
    ++generation
    invitation = null
    for (const controller of authControllers) controller.abort()
    for (const session of sessions.values()) for (const controller of [...session.inFlight, ...session.background]) controller.abort()
    sessions.clear()
    onInvalidate()
  }
  function clock() {
    const time = now()
    if (!Number.isSafeInteger(time) || time < lastTime || time < 0) {
      enabled = false
      invalidate()
      fail('clock_invalid')
    }
    lastTime = time
    return time
  }
  function live() {
    const time = clock()
    let gate = false, currentOwner = null
    try { gate = readBuildGate() === true; currentOwner = readOwner() } catch { /* Refuse. */ }
    if (!enabled || !gate) {
      if (enabled) { enabled = false; invalidate() }
      fail('off')
    }
    if (!safeId(currentOwner) || currentOwner !== ownerId) {
      enabled = false
      invalidate()
      fail('owner_changed')
    }
    return time
  }
  function sessionFor(id) {
    const time = live(), session = sessions.get(id)
    if (!session || session.state !== 'approved') fail('not_approved')
    if (time >= session.approvedAt + WEB_REMOTE_LIFETIME_MS || time >= session.activeAt + WEB_REMOTE_IDLE_MS) {
      revoke(id)
      fail('session_expired')
    }
    return session
  }
  async function account(token, requestSignal) {
    live()
    const capturedGeneration = generation
    if (typeof token !== 'string' || token.length < 1 || token.length > 12_000 || typeof verifyAccount !== 'function') fail('account_required')
    if (authCalls >= MAX_AUTH_CALLS) fail('capacity')
    ++authCalls
    const controller = new AbortController()
    const signal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal
    authControllers.add(controller)
    let timer, identity
    try {
      identity = await Promise.race([
        Promise.resolve().then(() => verifyAccount(token, { signal })),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Error('web_remote_account_required')) }, AUTH_TIMEOUT_MS) }),
      ])
    } catch (error) { fail(error?.message === 'web_remote_account_unavailable' ? 'account_unavailable' : 'account_required') }
    finally { clearTimeout(timer); --authCalls; authControllers.delete(controller) }
    const freshTime = live()
    if (capturedGeneration !== generation || signal.aborted) fail('account_required')
    if (!identity || identity.userId !== ownerId || !safeId(identity.sessionId) || !Number.isSafeInteger(identity.expiresAt) || identity.expiresAt <= freshTime
      || typeof identity.mfaRequired !== 'boolean' || !['aal1', 'aal2'].includes(identity.aal) || identity.mfaRequired && identity.aal !== 'aal2') fail('account_required')
    return identity
  }
  function revoke(id) {
    const session = sessions.get(id)
    if (session) for (const controller of [...session.inFlight, ...session.background]) controller.abort()
    sessions.delete(id)
    onRevoke(id)
  }
  /** Signs every browser out and closes the open code, but leaves Web remote
   * on: the owner's choice to enable it is not a browser's to undo. */
  function revokeAll() {
    invitation = null
    for (const id of [...sessions.keys()]) revoke(id)
  }
  function setEnabled(value) {
    if (typeof value !== 'boolean') fail('choice_invalid')
    invalidate()
    enabled = false
    ownerId = null
    if (!value) return
    if (readBuildGate() !== true) fail('build_disabled')
    const owner = readOwner()
    if (!safeId(owner)) fail('account_required')
    clock()
    enabled = true
    ownerId = owner
  }
  /** One open code at a time. A new code withdraws requests that were never
   * approved: their pairing room closes with the old code. */
  function openPairing() {
    const time = live()
    for (const [id, row] of sessions) if (row.state === 'pending') revoke(id)
    invitation = { nonce: randomBytes(32).toString('hex'), expiresAt: time + WEB_REMOTE_PAIRING_MS }
    return { ...invitation, owner: ownerId }
  }
  /** Called by the protocol once the browser revealed its committed nonce and
   * both sides can compute the same matching code. The browser has sent no
   * account token yet: it does so only after its user confirmed the codes. */
  function requestPairing(input) {
    const time = live()
    pairingLimit(time)
    if (!input || !invitation || time >= invitation.expiresAt || !same(invitation.nonce, input.invitation)) fail('invitation_invalid')
    if (!/^[a-f0-9]{64}$/.test(input.keyFingerprint) || !/^[a-f0-9]{64}$/.test(input.browserKeyFingerprint) || !/^\d{6}$/.test(input.code) || !label(input.browser) || !label(input.os)) fail('pairing_invalid')
    if (sessions.size >= MAX_BROWSERS || [...sessions.values()].filter(row => row.state === 'pending').length >= MAX_PENDING) fail('capacity')
    invitation = null
    const requestId = randomUUID()
    sessions.set(requestId, {
      requestId, code: input.code, keyFingerprint: input.keyFingerprint, browserKeyFingerprint: input.browserKeyFingerprint, browser: input.browser, os: input.os,
      accountSession: null, state: 'pending', expiresAt: time + WEB_REMOTE_PAIRING_MS,
      approvedAt: null, activeAt: null, lastUsedAt: null, inFlight: new Set(), background: new Set(), rate: windowLimit(60),
    })
    return { requestId, code: input.code, expiresAt: time + WEB_REMOTE_PAIRING_MS }
  }
  /** The browser user saw the same code on both screens. Only now does the
   * account token leave the browser, and only now may the PC approve. */
  async function confirmPairing(id, token, accountSessionId, signal) {
    const session = sessions.get(id)
    if (!session || session.state !== 'pending' || session.accountSession !== null) fail('not_pending')
    const time = live()
    if (time >= session.expiresAt) { revoke(id); fail('pairing_expired') }
    signInLimit(time)
    const identity = await account(token, signal)
    if (sessions.get(id) !== session || session.accountSession !== null) fail('not_pending')
    if (identity.sessionId !== accountSessionId) fail('account_changed')
    session.accountSession = identity.sessionId
    return { state: session.state, requestId: id, code: session.code }
  }
  function approve(id, code) {
    const time = live(), session = sessions.get(id)
    if (!session || session.state !== 'pending' || session.accountSession === null) fail('not_pending')
    if (time >= session.expiresAt) { revoke(id); fail('pairing_expired') }
    if (!same(code, session.code)) fail('code_mismatch')
    for (const [oldId, old] of sessions) if (oldId !== id && old.state === 'approved' && same(old.browserKeyFingerprint, session.browserKeyFingerprint)) revoke(oldId)
    session.state = 'approved'
    session.approvedAt = session.activeAt = time
  }
  function activity(id) { sessionFor(id).activeAt = clock() }
  async function pairingStatus(id, token, signal) {
    const session = sessions.get(id)
    if (!session || session.accountSession === null) fail('not_approved')
    session.rate(clock())
    const identity = await account(token, signal)
    if (sessions.get(id) !== session) fail('not_approved')
    if (identity.sessionId !== session.accountSession) fail('account_changed')
    if (session.state === 'approved') sessionFor(id)
    else if (clock() >= session.expiresAt) { revoke(id); fail('pairing_expired') }
    return { state: session.state, requestId: id, code: session.code }
  }
  async function execute(input, dispatch) {
    const session = sessionFor(input?.sessionId)
    session.rate(clock())
    if (session.inFlight.size >= MAX_IN_FLIGHT) fail('capacity')
    if (input.method === 'POST' && session.background.size >= 8) fail('capacity')
    const controller = new AbortController()
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal
    session.inFlight.add(controller)
    if (input.method === 'POST') session.background.add(controller)
    let retained = false
    try {
      const route = resolveWebRemoteRoute(input.method, input.path, input.body)
      const identity = await account(input.token, signal)
      if (sessionFor(input.sessionId) !== session) fail('not_approved')
      if (signal.aborted) fail('request_cancelled')
      if (identity.sessionId !== session.accountSession) { revoke(input.sessionId); fail('account_changed') }
      if (typeof dispatch !== 'function') fail('upstream_unavailable')
      const output = await dispatch({ ...route, sessionId: input.sessionId, keyFingerprint: session.keyFingerprint, signal })
      if (sessionFor(input.sessionId) !== session || signal.aborted) fail('not_approved')
      if (clock() >= identity.expiresAt) { revoke(input.sessionId); fail('account_required') }
      session.lastUsedAt = clock()
      if (input.method === 'POST') session.activeAt = session.lastUsedAt
      if (typeof output?.completion?.then === 'function') {
        session.background.add(controller)
        retained = true
        void Promise.resolve(output.completion).catch(() => undefined).finally(() => session.background.delete(controller))
      }
      return output
    } catch (error) {
      if (error?.message === 'web_remote_account_required' && sessions.get(input.sessionId) !== session) fail('not_approved')
      throw error
    } finally { session.inFlight.delete(controller); if (!retained) session.background.delete(controller) }
  }
  function snapshot() {
    if (enabled) { try { live() } catch { /* Snapshot reflects the invalidation. */ } }
    for (const [id, row] of sessions) {
      if (row.state === 'pending' && lastTime >= row.expiresAt
        || row.state === 'approved' && (lastTime >= row.approvedAt + WEB_REMOTE_LIFETIME_MS || lastTime >= row.activeAt + WEB_REMOTE_IDLE_MS)) revoke(id)
    }
    return {
      enabled,
      pending: [...sessions.values()].filter(row => row.state === 'pending' && row.accountSession !== null).map(row => ({ requestId: row.requestId, browser: row.browser, os: row.os, code: row.code, expiresAt: row.expiresAt })),
      matching: [...sessions.values()].filter(row => row.state === 'pending' && row.accountSession === null).map(row => ({ requestId: row.requestId, browser: row.browser, os: row.os, code: row.code, expiresAt: row.expiresAt })),
      browsers: [...sessions.values()].filter(row => row.state === 'approved').map(row => ({ requestId: row.requestId, browser: row.browser, os: row.os, lastUsedAt: row.lastUsedAt })),
    }
  }
  return Object.freeze({ setEnabled, openPairing, requestPairing, confirmPairing, pairingStatus, approve, deny: revoke, revoke, revokeAll, activity, execute, snapshot })
}
