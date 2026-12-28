import * as crypto from "node:crypto"
import { isRecord } from "../../isRecord.ts"
import { SessionConfigError } from "./sessionErrors.ts"
import {
  ensureCodevalancheSessionRevocationStoreIntegrity,
  isCodevalancheSessionJtiRevoked,
  nextCodevalancheSessionIssuedAtMs,
  revokeCodevalancheSessionJti,
} from "./sessionRevocation.ts"
import type { IdentityClaims } from "./sessionTypes.ts"

type CodevalancheSessionGlobal = typeof globalThis & {
  __codevalancheDevSessionSecret?: string
}

type CodevalancheSessionTokenPayload =
  | IdentityClaims
  | {
    claims: IdentityClaims
    jti: string
    issuedAtMs?: number
  }

/**
 * Returns the secret used to sign session cookies.
 * In production, it MUST be set via CODEVALANCHE_SESSION_SECRET.
 * In development, we fall back to a random secret for convenience if not provided.
 */
function getSessionSecret(): string {
  const envSecret = process.env.CODEVALANCHE_SESSION_SECRET
  if (envSecret && envSecret.length >= 16) {
    return envSecret
  }

  // Missing or unfamiliar modes are not evidence that this is a dev server.
  if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") {
    throw new SessionConfigError(
      "CODEVALANCHE_SESSION_SECRET environment variable is required outside explicit development or test mode."
    )
  }

  // Auto-generate for dev if missing.
  const sessionGlobal = globalThis as CodevalancheSessionGlobal
  sessionGlobal.__codevalancheDevSessionSecret ??= crypto.randomBytes(32).toString("hex")
  return sessionGlobal.__codevalancheDevSessionSecret
}

/**
 * A key for one named purpose, derived from the session-signing secret. Whoever
 * holds that secret can already sign sessions, so a MAC under a derived key
 * never trusts anything the session authority itself would not.
 */
export function deriveCodevalancheSessionPurposeKey(purpose: string): Buffer {
  return crypto.createHmac("sha256", getSessionSecret()).update(`codevalanche.session-purpose-key.v1\0${purpose}`).digest()
}

/**
 * Signs user claims into a JWT-like string: base64Url(json).signature
 */
export async function signCodevalancheSession(claims: IdentityClaims): Promise<string> {
  if (!ensureCodevalancheSessionRevocationStoreIntegrity()) {
    throw new SessionConfigError("Codevalanche session revocation store is unavailable.")
  }
  const secret = getSessionSecret()
  const payload = Buffer.from(JSON.stringify({
    claims,
    jti: crypto.randomUUID(),
    issuedAtMs: nextCodevalancheSessionIssuedAtMs(),
  })).toString("base64url")
  const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url")
  return `${payload}.${signature}`
}

/**
 * Verifies a signed session token and returns the claims.
 * Throws SessionConfigError if secret is missing in prod.
 * Returns null if token is invalid or tampered with.
 */
export async function verifyCodevalancheSession(token: string): Promise<IdentityClaims | null> {
  return verifyCodevalancheSessionSync(token)
}

/**
 * Synchronous variant for callers that cannot await (e.g. the legacy
 * tenant-context resolver used by server components).
 */
export function verifyCodevalancheSessionSync(token: string): IdentityClaims | null {
  const payload = readCodevalancheSessionTokenPayload(token)
  if (!payload) return null

  const expiresMs = Date.parse(payload.claims.expiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    return null
  }
  if (isCodevalancheSessionJtiRevoked({
    userId: payload.claims.userId,
    jti: payload.jti,
    issuedAtMs: payload.issuedAtMs,
  })) {
    return null
  }

  return payload.claims
}

export function revokeCodevalancheSessionToken(
  token: string,
  deps: Parameters<typeof revokeCodevalancheSessionJti>[1] = {},
): boolean {
  const payload = readCodevalancheSessionTokenPayload(token)
  // Invalid/expired input has no live capability to revoke, and neither has a
  // legacy token without JTI: the gate refuses it (CV-005).
  if (!payload) return true
  const expiresAtMs = Date.parse(payload.claims.expiresAt)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return true
  // Always retry the durable write, even when this JTI is already denied in
  // process memory after a previous persistence failure.
  return revokeCodevalancheSessionJti({
    userId: payload.claims.userId,
    jti: payload.jti,
    expiresAt: payload.claims.expiresAt,
  }, deps)
}

function readCodevalancheSessionTokenPayload(token: string): {
  claims: IdentityClaims
  jti: string
  issuedAtMs: number | null
} | null {
  if (!token) return null

  const parts = token.split(".")
  if (parts.length !== 2) return null

  const [payload, signature] = parts
  const secret = getSessionSecret()

  const expectedSignature = crypto.createHmac("sha256", secret).update(payload).digest("base64url")

  // Constant time comparison to prevent timing attacks
  if (signature.length !== expectedSignature.length) return null
  try {
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
      return null
    }
  } catch {
    return null
  }

  try {
    const claimsJson = Buffer.from(payload, "base64url").toString("utf-8")
    const parsed = JSON.parse(claimsJson) as CodevalancheSessionTokenPayload
    if (isCodevalancheSessionEnvelope(parsed) && parsed.jti.length > 0) {
      return {
        claims: parsed.claims,
        jti: parsed.jti,
        issuedAtMs: Number.isFinite(parsed.issuedAtMs)
          ? Number(parsed.issuedAtMs)
          : null,
      }
    }
    // CV-005: a legacy two-part token (bare claims, no JTI) cannot be revoked,
    // so "sign out everywhere" could never reach it. Every current minter --
    // this module, the shell's local-owner cookie, the mobile bridge -- writes
    // the envelope, so a token without one is refused at the gate.
    return null
  } catch {
    return null
  }
}

function isCodevalancheSessionEnvelope(value: CodevalancheSessionTokenPayload): value is {
  claims: IdentityClaims
  jti: string
  issuedAtMs?: number
} {
  return Boolean(
    value &&
    typeof value === "object" &&
    "claims" in value &&
    "jti" in value &&
    typeof (value as { jti?: unknown }).jti === "string" &&
    isRecord(value.claims) &&
    typeof value.claims.tenantId === "string" &&
    typeof value.claims.userId === "string" &&
    typeof value.claims.expiresAt === "string",
  )
}
