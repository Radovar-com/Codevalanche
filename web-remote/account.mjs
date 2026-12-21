const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const refuse = () => { throw Error('web_remote_account_required') }
const validTime = value => Number.isSafeInteger(value) && value > 0
const level = value => value === 'aal1' || value === 'aal2'

/** Pure projection after account verification. Never call with browser input. */
export function buildWebRemoteAccountIdentity({ verifiedUserId, verifiedClaims, activeSessionIds, assurance, blocked, now = Date.now() }) {
  const claims = verifiedClaims
  if (!validTime(now) || typeof verifiedUserId !== 'string' || !UUID.test(verifiedUserId)
    || claims?.sub !== verifiedUserId || typeof claims?.session_id !== 'string' || !UUID.test(claims.session_id)
    || !Array.isArray(activeSessionIds) || !activeSessionIds.includes(claims.session_id) || blocked !== false
    || !validTime(claims.exp) || !validTime(claims.exp * 1000) || claims.exp * 1000 <= now
    || !level(assurance?.currentLevel) || !level(assurance?.nextLevel)
    || (claims.aal ?? 'aal1') !== assurance.currentLevel
    || assurance.nextLevel === 'aal2' && assurance.currentLevel !== 'aal2') refuse()
  return {
    version: 1, scope: 'web-remote', userId: verifiedUserId, sessionId: claims.session_id,
    aal: assurance.currentLevel, mfaRequired: assurance.nextLevel === 'aal2',
    expiresAt: Math.min(claims.exp * 1000, now + 60_000),
  }
}

const exact = (object, fields) => object && typeof object === 'object' && !Array.isArray(object)
  && Object.keys(object).length === fields.length && fields.every(field => Object.hasOwn(object, field))

// The server authenticates this exact bearer via getUser and checks its session.
// Only read the authenticated bearer after the matching online reply. The fresh
// factor count comes from the service, including when its OAuth MFA gate is off.
function currentIdentity(envelope, requestId, token, origin, now) {
  if (!exact(envelope, ['apiVersion', 'requestId', 'ok', 'data']) || envelope.apiVersion !== 2
    || envelope.ok !== true || envelope.requestId !== requestId) refuse()
  const data = envelope.data
  if (!exact(data, ['userId', 'sessionId', 'policyVersion', 'qualified', 'verifiedFactorCount',
    'credentialChangedAt', 'recoveryOnly', 'sessionActive']) || data.qualified !== true || data.recoveryOnly !== false
    || data.sessionActive !== true || !validTime(data.policyVersion) || !Number.isSafeInteger(data.verifiedFactorCount)
    || data.verifiedFactorCount < 0 || !UUID.test(data.userId) || !UUID.test(data.sessionId)
    || (data.credentialChangedAt !== null && typeof data.credentialChangedAt !== 'string')) refuse()
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) refuse()
  const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
  const claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(part), char => char.charCodeAt(0))))
  if (claims?.iss !== origin + '/auth/v1' || !level(claims.aal)) refuse()
  return buildWebRemoteAccountIdentity({
    verifiedUserId: data.userId, verifiedClaims: claims, activeSessionIds: [data.sessionId], blocked: false,
    assurance: { currentLevel: claims.aal, nextLevel: data.verifiedFactorCount > 0 ? 'aal2' : 'aal1' }, now,
  })
}

/** Desktop-only HTTP verifier. Endpoint/config are private owner configuration,
 * never fields accepted from the web client. No identity cache: each admission
 * checks current revocation and factors at the existing account authority. */
export function createWebRemoteAccountVerifier({ endpoint, publishableKey, fetchImplementation = globalThis.fetch, now = Date.now } = {}) {
  let url
  try { url = new URL(endpoint) } catch { throw Error('web_remote_account_configuration') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search || url.pathname !== '/functions/v1/codevalanche-account'
    || typeof publishableKey !== 'string' || !publishableKey || publishableKey.length > 4096 || /[\r\n]/.test(publishableKey)) throw Error('web_remote_account_configuration')
  return async function verify(token, { signal } = {}) {
    if (typeof token !== 'string' || token.length < 1 || token.length > 12_000 || /[\r\n\s]/.test(token)) refuse()
    try {
      const requestId = crypto.randomUUID()
      const response = await fetchImplementation(url.href, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
        headers: { 'Content-Type': 'application/json', apikey: publishableKey, Authorization: `Bearer ${token}` },
        body: JSON.stringify({ apiVersion: 2, action: 'remote.policy.evidence', requestId }),
      }).catch(() => { throw Error('web_remote_account_unavailable') })
      if (response.status === 429 || response.status >= 500) throw Error('web_remote_account_unavailable')
      if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) refuse()
      const reader = response.body?.getReader()
      if (!reader) refuse()
      const chunks = []
      let size = 0
      try {
        while (true) {
          const { value, done } = await reader.read().catch(() => { throw Error('web_remote_account_unavailable') })
          if (done) break
          size += value.byteLength
          if (size > 16_384) { void reader.cancel().catch(() => {}); refuse() }
          chunks.push(value)
        }
      } finally { reader.releaseLock() }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      if (signal?.aborted) refuse()
      return currentIdentity(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), requestId, token, url.origin, now())
    } catch (error) { if (error?.message === 'web_remote_account_unavailable') throw error; refuse() }
  }
}
