const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const refuse = () => { throw Error('web_remote_account_required') }
const validTime = value => Number.isSafeInteger(value) && value > 0
const level = value => value === 'aal1' || value === 'aal2'

/** Edge Function leaf, AFTER existing getUser(token), active-session RPC,
 * blocked/deletion checks and account rate limit have succeeded. This pure
 * function does not verify a JWT. Its arguments must never come from req.json.
 * assurance combines this verified token's AAL with a fresh authoritative MFA
 * factor lookup for that exact user (see server/edgeIdentityAction.mjs).
 * No new credential store, password path, table, GRANT, or RLS is introduced. */
export function buildWebRemoteAccountIdentity({ verifiedUserId, verifiedClaims, activeSessionIds, assurance, blocked, now = Date.now() }) {
  const claims = verifiedClaims
  if (!validTime(now) || !UUID.test(verifiedUserId) || claims?.sub !== verifiedUserId || !UUID.test(claims?.session_id)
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
      const response = await fetchImplementation(url.href, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
        headers: { 'Content-Type': 'application/json', apikey: publishableKey, Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'get-web-remote-identity' }),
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
      const identity = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const fields = ['version', 'scope', 'userId', 'sessionId', 'aal', 'mfaRequired', 'expiresAt']
      if (!identity || typeof identity !== 'object' || Array.isArray(identity) || Object.keys(identity).sort().join(',') !== fields.sort().join(',')
        || identity.version !== 1 || identity.scope !== 'web-remote' || !UUID.test(identity.userId) || !UUID.test(identity.sessionId)
        || !level(identity.aal) || typeof identity.mfaRequired !== 'boolean' || identity.mfaRequired && identity.aal !== 'aal2'
        || !validTime(identity.expiresAt) || identity.expiresAt <= now() || identity.expiresAt > now() + 60_000 || signal?.aborted) refuse()
      return identity
    } catch (error) { if (error?.message === 'web_remote_account_unavailable') throw error; refuse() }
  }
}
