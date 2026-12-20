import { isCodevalancheDevelopmentRuntime } from "../runtimeMode.ts"

export const CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER = "x-codevalanche-auth-verified"
export const CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER = "x-codevalanche-auth-signature"
export const CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER = "x-codevalanche-auth-expires-at"
export const CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER = "x-codevalanche-auth-provider"
export const CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER = "x-codevalanche-tenant-id"
export const CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER = "x-codevalanche-user-id"
export const CODEVALANCHE_ENTERPRISE_AUTH_ROLES_HEADER = "x-codevalanche-roles"
export const CODEVALANCHE_ENTERPRISE_AUTH_PROJECT_ROLES_HEADER = "x-codevalanche-project-roles"

export type CodevalancheEnterpriseAuthSession = {
  tenantId: string
  userId: string
  roles: string[]
  projectRoles?: Record<string, string[]>
  provider: string
  expiresAt: string
}

export type CodevalancheEnterpriseAuthVerification = {
  status: "pass" | "blocked"
  session: CodevalancheEnterpriseAuthSession | null
  blockingReasons: string[]
}

export type CodevalancheEnterpriseAuthProductionConfigInput = {
  nodeEnv?: string
  identityAdapter?: string
  requireEnterpriseAuth?: string
  headerSecret?: string | null
}

const DEFAULT_MAX_TTL_SECONDS = 8 * 60 * 60

/**
 * Refuses an hmac-proxy runtime with no HMAC header secret.
 *
 * The early return was `nodeEnv !== "production"`, so an UNSET NODE_ENV skipped
 * the whole assertion. It now runs unless development or test is explicitly
 * declared. Note the residual on `input.nodeEnv`: it is still a caller-supplied
 * override of a gate input (the F-W8-3b class), but after this change the only
 * values that weaken the gate are the two explicit development spellings, not
 * every string that happens not to be "production".
 */
export function assertCodevalancheEnterpriseAuthProductionConfig(
  input: CodevalancheEnterpriseAuthProductionConfigInput = {},
) {
  const nodeEnv = input.nodeEnv ?? process.env.NODE_ENV
  if (isCodevalancheDevelopmentRuntime({ NODE_ENV: nodeEnv })) {
    return
  }

  if (!isHmacProxyActive(input)) {
    // Production HMAC enforcement only applies when the hmac-proxy adapter is
    // active. Other adapters (local-dev, enterprise-oidc) are guarded elsewhere.
    return
  }

  const secret = (input.headerSecret ?? process.env.CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET ?? "").trim()
  if (!secret) {
    throw new Error(
      "CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET is required in production for the hmac-proxy adapter.",
    )
  }
}

function isHmacProxyActive(input: CodevalancheEnterpriseAuthProductionConfigInput): boolean {
  const explicitAdapter = (input.identityAdapter ?? process.env.CODEVALANCHE_IDENTITY_ADAPTER ?? "")
    .trim()
    .toLowerCase()
  if (explicitAdapter === "hmac-proxy") {
    return true
  }
  if (explicitAdapter === "local-dev" || explicitAdapter === "enterprise-oidc") {
    return false
  }
  const requireEnterpriseAuth = input.requireEnterpriseAuth ?? process.env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH
  return requireEnterpriseAuth === "1"
}

// `env` is injectable so callers that own an explicit environment (see
// LocalDevIdentityProvider, PLB-3) resolve this from that environment instead
// of reaching around their own seam into the ambient process.env. Defaults to
// the live process.env object, so existing callers are unchanged.
export function isCodevalancheEnterpriseAuthRequired(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
) {
  return env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH === "1"
}

export function isCodevalancheEnterpriseAuthMiddlewareCoveredPath(pathname: string) {
  return (
    pathname === "/api/ai-usage" ||
    pathname.startsWith("/api/ai-usage/") ||
    pathname === "/api/codevalanche" ||
    pathname.startsWith("/api/codevalanche/") ||
    pathname === "/api/codevalanche-desktop" ||
    pathname.startsWith("/api/codevalanche-desktop/") ||
    pathname === "/studio" ||
    pathname.startsWith("/studio/")
  )
}

export function normalizeCodevalancheAuthSegment(value: string | null) {
  const normalized = (value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return normalized || null
}

export function normalizeCodevalancheAuthRoles(value: string | null) {
  const roles = (value || "")
    .split(",")
    .map((role) => normalizeCodevalancheAuthSegment(role))
    .filter((role): role is string => Boolean(role))
  return roles.length > 0 ? roles : ["owner"]
}

export function readCodevalancheEnterpriseAuthSession(headers: Headers): CodevalancheEnterpriseAuthSession | null {
  const tenantId = normalizeCodevalancheAuthSegment(headers.get(CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER))
  const userId = normalizeCodevalancheAuthSegment(headers.get(CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER))
  const provider = normalizeCodevalancheAuthSegment(headers.get(CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER))
  const roles = normalizeRequiredCodevalancheAuthRoles(headers.get(CODEVALANCHE_ENTERPRISE_AUTH_ROLES_HEADER))
  const projectRoles = parseCodevalancheEnterpriseAuthProjectRolesHeader(
    headers.get(CODEVALANCHE_ENTERPRISE_AUTH_PROJECT_ROLES_HEADER),
  )
  const expiresAt = normalizeExpiresAt(headers.get(CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER))
  if (!tenantId || !userId || !provider || !roles || !expiresAt) {
    return null
  }

  const session: CodevalancheEnterpriseAuthSession = {
    tenantId,
    userId,
    roles,
    provider,
    expiresAt,
  }
  if (Object.keys(projectRoles).length > 0) {
    session.projectRoles = projectRoles
  }
  return session
}

export async function verifyCodevalancheEnterpriseAuthHeaders(
  headers: Headers,
  input?: {
    now?: Date
    secret?: string
  },
): Promise<CodevalancheEnterpriseAuthVerification> {
  const secret = (input?.secret ?? process.env.CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET ?? "").trim()
  const session = readCodevalancheEnterpriseAuthSession(headers)
  const blockingReasons: string[] = []

  if (!secret) {
    blockingReasons.push("CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET is required before enterprise auth headers are trusted.")
  }
  if (!session) {
    blockingReasons.push("Enterprise auth session headers are incomplete.")
  }

  const now = input?.now ?? new Date()
  if (session) {
    const expiresAtMs = Date.parse(session.expiresAt)
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()) {
      blockingReasons.push("Enterprise auth session is expired.")
    }
    const maxTtlSeconds = readMaxTtlSeconds()
    if (expiresAtMs - now.getTime() > maxTtlSeconds * 1000) {
      blockingReasons.push(`Enterprise auth session exceeds the maximum ${maxTtlSeconds}s TTL.`)
    }
  }

  const signature = normalizeSignature(headers.get(CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER))
  if (!signature) {
    blockingReasons.push("Enterprise auth signature is missing.")
  }

  if (secret && session && signature && blockingReasons.length === 0) {
    const expected = await createCodevalancheEnterpriseAuthSignature(session, secret)
    if (!timingSafeEqualHex(signature, expected)) {
      blockingReasons.push("Enterprise auth signature is invalid.")
    }
  }

  return {
    status: blockingReasons.length > 0 ? "blocked" : "pass",
    session: blockingReasons.length > 0 ? null : session,
    blockingReasons,
  }
}

export async function createCodevalancheEnterpriseAuthSignature(
  session: CodevalancheEnterpriseAuthSession,
  secret: string,
) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(buildSignaturePayload(session)),
  )
  return bytesToHex(new Uint8Array(signature))
}

export function sanitizeCodevalancheEnterpriseAuthRequestHeaders(headers: Headers) {
  const sanitized = new Headers(headers)
  sanitized.delete(CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER)
  return sanitized
}

export function writeVerifiedCodevalancheEnterpriseAuthHeaders(
  headers: Headers,
  session: CodevalancheEnterpriseAuthSession,
) {
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER, "1")
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER, session.tenantId)
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER, session.userId)
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_ROLES_HEADER, session.roles.join(","))
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_PROJECT_ROLES_HEADER, canonicalizeCodevalancheEnterpriseAuthProjectRoles(session.projectRoles))
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER, session.provider)
  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER, session.expiresAt)
}

function buildSignaturePayload(session: CodevalancheEnterpriseAuthSession) {
  return [
    session.tenantId,
    session.userId,
    session.roles.join(","),
    canonicalizeCodevalancheEnterpriseAuthProjectRoles(session.projectRoles),
    session.provider,
    session.expiresAt,
  ].join("\n")
}

export function parseCodevalancheEnterpriseAuthProjectRolesHeader(
  value: string | null,
): Record<string, string[]> {
  if (!value) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {}
  }
  const result: Record<string, string[]> = {}
  for (const [projectId, roles] of Object.entries(parsed as Record<string, unknown>)) {
    const normalizedProjectId = normalizeCodevalancheAuthSegment(projectId)
    if (!normalizedProjectId || !Array.isArray(roles)) continue
    const normalizedRoles = [...new Set(
      roles
        .map((role) => typeof role === "string" ? normalizeCodevalancheAuthSegment(role) : null)
        .filter((role): role is string => Boolean(role)),
    )].sort()
    if (normalizedRoles.length > 0) {
      result[normalizedProjectId] = normalizedRoles
    }
  }
  return result
}

export function canonicalizeCodevalancheEnterpriseAuthProjectRoles(
  value: Record<string, readonly string[]> | null | undefined,
) {
  const normalized: Record<string, string[]> = {}
  for (const [projectId, roles] of Object.entries(value || {})) {
    const normalizedProjectId = normalizeCodevalancheAuthSegment(projectId)
    if (!normalizedProjectId) continue
    const normalizedRoles = [...new Set(
      roles
        .map((role) => normalizeCodevalancheAuthSegment(role))
        .filter((role): role is string => Boolean(role)),
    )].sort()
    if (normalizedRoles.length > 0) {
      normalized[normalizedProjectId] = normalizedRoles
    }
  }
  return JSON.stringify(Object.fromEntries(Object.entries(normalized).sort(([left], [right]) => left.localeCompare(right))))
}

function normalizeRequiredCodevalancheAuthRoles(value: string | null) {
  const roles = (value || "")
    .split(",")
    .map((role) => normalizeCodevalancheAuthSegment(role))
    .filter((role): role is string => Boolean(role))
  return roles.length > 0 ? roles : null
}

function normalizeExpiresAt(value: string | null) {
  if (!value) {
    return null
  }
  const parsed = /^\d+$/.test(value.trim())
    ? new Date(Number(value.trim()))
    : new Date(value.trim())
  if (!Number.isFinite(parsed.getTime())) {
    return null
  }
  return parsed.toISOString()
}

function normalizeSignature(value: string | null) {
  const normalized = (value || "").trim().toLowerCase().replace(/^sha256=/, "")
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null
}

function readMaxTtlSeconds() {
  const parsed = Number(process.env.CODEVALANCHE_ENTERPRISE_AUTH_MAX_TTL_SECONDS)
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed)
  }
  return DEFAULT_MAX_TTL_SECONDS
}

function timingSafeEqualHex(left: string, right: string) {
  if (left.length !== right.length) {
    return false
  }
  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return diff === 0
}

function bytesToHex(bytes: Uint8Array) {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}
