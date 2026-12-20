// Canonical public P2-01 Account API v2 DTO. Tokens and OS custody material
// are never fields of this projection. Assurance is displayed, not authorization.
export type ProductAccountPrincipal = {
  userId: string; sessionId: string; clientId: string | null
  aal: "aal1" | "aal2"; mfaVerifiedAt: string | null; emailVerified: boolean
}
export type ProductAccountPolicy = {
  status: "active" | "suspended" | "deletion_pending" | "deleted"
  suspendedUntil: string | null; policyVersion: number
  limits: { enabled: boolean; maxHosts: number; maxControllers: number; maxConcurrentRuns: number }
}
type ProductAccountOverview = {
  user: { id: string; email: string | null; displayName: string; bio: string; emailVerified: boolean }
  principal: ProductAccountPrincipal; policy: ProductAccountPolicy
  signInMethods: Array<{ id: string; provider: string; createdAt: string | null }>
  sessions: Array<{ id: string; createdAt: string | null; lastSeenAt: string | null; userAgent: string | null; current: boolean }>
  deletion: { scheduledFor: string; status: "pending" } | null; analyticsConsent: boolean; consentGeneration: number | null
}
const invalid = (): never => { throw new Error("account_response_invalid") }
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid()
}
function text(value: unknown, limit = 512): string { return typeof value === "string" && value.length <= limit ? value : invalid() }
function bool(value: unknown): boolean { return typeof value === "boolean" ? value : invalid() }
function integer(value: unknown, positive = false): number { return typeof value === "number" && Number.isSafeInteger(value) && value >= (positive ? 1 : 0) ? value : invalid() }
function nullableText(value: unknown, limit = 512): string | null { return value === null ? null : text(value, limit) }
function date(value: unknown): string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)) ? value : invalid() }
function nullableDate(value: unknown): string | null { return value === null ? null : date(value) }
function uuid(value: unknown): string { const id = text(value, 36); return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ? id : invalid() }
function rows(value: unknown): unknown[] { return Array.isArray(value) && value.length <= 256 ? value : invalid() }

/** Validate the common envelope data and explicitly project only public fields. */
export function projectProductAccountOverview(value: unknown, expected: { userId: string; sessionId: string }): ProductAccountOverview {
  const data = record(value), user = record(data.user), principal = record(data.principal), policy = record(data.policy), limits = record(policy.limits)
  const userId = uuid(user.id), principalUserId = uuid(principal.userId), sessionId = uuid(principal.sessionId)
  if (userId !== expected.userId || principalUserId !== expected.userId) throw new Error("subject_mismatch")
  if (sessionId !== expected.sessionId) throw new Error("session_revoked")
  if (principal.aal !== "aal1" && principal.aal !== "aal2") return invalid()
  if (!["active", "suspended", "deletion_pending", "deleted"].includes(String(policy.status))) return invalid()
  const deletion = data.deletion === null ? null : record(data.deletion)
  if (deletion && deletion.status !== "pending") return invalid()
  return {
    user: { id: userId, email: nullableText(user.email, 320), displayName: text(user.displayName, 80), bio: text(user.bio, 500), emailVerified: bool(user.emailVerified) },
    principal: { userId: principalUserId, sessionId, clientId: nullableText(principal.clientId), aal: principal.aal, mfaVerifiedAt: nullableDate(principal.mfaVerifiedAt), emailVerified: bool(principal.emailVerified) },
    policy: { status: policy.status as ProductAccountPolicy["status"], suspendedUntil: nullableDate(policy.suspendedUntil), policyVersion: integer(policy.policyVersion, true),
      limits: { enabled: bool(limits.enabled), maxHosts: integer(limits.maxHosts), maxControllers: integer(limits.maxControllers), maxConcurrentRuns: integer(limits.maxConcurrentRuns) } },
    signInMethods: rows(data.signInMethods).map(item => { const row = record(item); return { id: text(row.id), provider: text(row.provider), createdAt: nullableDate(row.createdAt) } }),
    sessions: rows(data.sessions).map(item => { const row = record(item); return { id: uuid(row.id), createdAt: nullableDate(row.createdAt), lastSeenAt: nullableDate(row.lastSeenAt), userAgent: nullableText(row.userAgent, 1024), current: bool(row.current) } }),
    deletion: deletion ? { scheduledFor: date(deletion.scheduledFor), status: "pending" } : null,
    analyticsConsent: bool(data.analyticsConsent),
    consentGeneration: data.consentGeneration === undefined ? null : integer(data.consentGeneration, true),
  }
}
