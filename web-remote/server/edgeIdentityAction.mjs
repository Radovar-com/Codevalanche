import { buildWebRemoteAccountIdentity } from '../account.mjs'

/** Called exclusively inside codevalanche-account's existing authenticated
 * middleware, AFTER getUser(token), active session RPC, account-state check
 * and rate limit. Never pass req.json() as this context. No service key, user
 * email, factor secret, access token or refresh token enters the response. */
export async function readWebRemoteEdgeIdentity({ service, user, claims, sessions, state, token }) {
  if (!user?.id || !user.email_confirmed_at || typeof token !== 'string' || !token || claims?.sub !== user.id
    || !Array.isArray(sessions) || state?.blocked || state?.deletion_scheduled_for) throw Error('web_remote_account_required')
  // Uses the already pinned Supabase SDK's admin MFA API. Browser-supplied
  // factor lists or decoded-only JWT assurance are never authorization input.
  const factors = await service.auth.admin.mfa.listFactors({ userId: user.id })
  if (factors.error || !Array.isArray(factors.data?.factors)
    || factors.data.factors.some(factor => !['verified', 'unverified'].includes(factor.status))) throw Error('web_remote_account_required')
  const currentLevel = claims.aal ?? 'aal1'
  return buildWebRemoteAccountIdentity({
    verifiedUserId: user.id,
    verifiedClaims: claims,
    activeSessionIds: sessions.map(session => session.id),
    assurance: { currentLevel, nextLevel: factors.data.factors.some(factor => factor.status === 'verified') ? 'aal2' : 'aal1' },
    blocked: false,
  })
}
