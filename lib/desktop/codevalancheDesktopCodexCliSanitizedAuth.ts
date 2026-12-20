const OPENAI_AUTH_CLAIMS = "https://api.openai.com/auth"
const MAX_TOKEN_BYTES = 512 * 1024

export type CodevalancheDesktopCodexCliSanitizedAuthState =
  | { readonly state: "invalid" }
  | { readonly state: "reconnect_required"; readonly renewable: boolean; readonly accountId: string; readonly planType: string | null; readonly email: string | null }
  | { readonly state: "unsupported"; readonly authMode: "api_key" | "other" }
  | {
    readonly state: "ready"
    readonly accessToken: string
    readonly accountId: string
    readonly idToken: string
    readonly planType: string | null
    /** OIDC email from the id token — display identity only, never authority. */
    readonly email: string | null
  }

export function inspectCodevalancheDesktopCodexCliManagedAuth(
  bytes: Buffer,
  nowMs = Date.now(),
): CodevalancheDesktopCodexCliSanitizedAuthState {
  let document: unknown
  try {
    document = JSON.parse(bytes.toString("utf8"))
  } catch {
    return { state: "invalid" }
  }
  if (!isRecord(document)) return { state: "invalid" }
  if (document.auth_mode !== "chatgpt") {
    return {
      state: "unsupported",
      authMode: document.auth_mode === "apikey" ? "api_key" : "other",
    }
  }
  // Fields the Codex CLI adds over time (it ignores keys it does not know) are
  // tolerated: an exact-key match read every newer auth.json as unreadable, so
  // Codex vanished on 1.1.1 (owner, 30 Oct 2026). Every other credential kind
  // Codex knows must still be absent, and the ChatGPT tokens below are checked
  // as strictly as before. Only these four tokens are ever copied onward.
  if (
    !isNullish(document.OPENAI_API_KEY)
    || !isNullish(document.agent_identity)
    || !isNullish(document.personal_access_token)
    || !isNullish(document.bedrock_api_key)
    || !isNullish(document.bedrock_access_keys)
    || !isNullishOrDate(document.last_refresh)
  ) return { state: "invalid" }

  const tokens = document.tokens
  if (!isRecord(tokens)) return { state: "invalid" }
  if (
    !isBoundedString(tokens.id_token, MAX_TOKEN_BYTES)
    || !isBoundedString(tokens.access_token, MAX_TOKEN_BYTES)
    || !isBoundedString(tokens.refresh_token, MAX_TOKEN_BYTES)
    || !isBoundedString(tokens.account_id, 256)
  ) return { state: "invalid" }

  const idClaims = parseJwt(tokens.id_token)
  const accessClaims = parseJwt(tokens.access_token)
  if (!idClaims || !accessClaims) return { state: "invalid" }
  const idIdentity = readIdentity(idClaims)
  const accessIdentity = readIdentity(accessClaims)
  if (
    !idIdentity
    || !accessIdentity
    || idIdentity.userId !== accessIdentity.userId
    || idIdentity.accountId !== tokens.account_id
    || accessIdentity.accountId !== tokens.account_id
    || (
      idIdentity.subject !== null
      && accessIdentity.subject !== null
      && idIdentity.subject !== accessIdentity.subject
    )
    || (
      idIdentity.planType !== null
      && accessIdentity.planType !== null
      && idIdentity.planType !== accessIdentity.planType
    )
  ) return { state: "invalid" }

  const expiresAtMs = readJwtExpirationMs(accessClaims.exp)
  // Expiry changes native renewal readiness, not the validated display
  // identity. Never expose expired credential bytes as a ready credential.
  const identity = {
    accountId: tokens.account_id,
    planType: accessIdentity.planType ?? idIdentity.planType,
    email: typeof idClaims.email === "string" && idClaims.email.trim()
      ? idClaims.email.trim().toLowerCase() : null,
  }
  if (
    expiresAtMs === null
    || expiresAtMs <= nowMs
  ) return {
    state: "reconnect_required", ...identity,
    renewable: expiresAtMs !== null && expiresAtMs <= nowMs
      && !isCodevalancheDesktopCodexCliDisabledRefresh(tokens.refresh_token),
  }

  return {
    state: "ready",
    accessToken: tokens.access_token,
    accountId: tokens.account_id,
    idToken: tokens.id_token,
    planType: accessIdentity.planType ?? idIdentity.planType,
    email: typeof idClaims.email === "string" && idClaims.email.trim()
      ? idClaims.email.trim().toLowerCase()
      : null,
  }
}

export function isCodevalancheDesktopCodexCliDisabledRefresh(token: string): boolean {
  return /^codevalanche-disabled-refresh-/u.test(token)
}

function parseJwt(token: string): Record<string, unknown> | null {
  const segments = token.split(".")
  if (segments.length !== 3 || segments.some((segment) => !isCanonicalBase64Url(segment))) {
    return null
  }
  try {
    const header = JSON.parse(Buffer.from(segments[0] as string, "base64url").toString("utf8"))
    const claims = JSON.parse(Buffer.from(segments[1] as string, "base64url").toString("utf8"))
    if (!isRecord(header) || !isRecord(claims)) return null
    return claims
  } catch {
    return null
  }
}

function readIdentity(claims: Record<string, unknown>): {
  readonly accountId: string
  readonly planType: string | null
  readonly subject: string | null
  readonly userId: string
} | null {
  const auth = claims[OPENAI_AUTH_CLAIMS]
  if (!isRecord(auth)) return null
  const subject = claims.sub
  const accountId = auth.chatgpt_account_id
  const planType = optionalBoundedString(auth.chatgpt_plan_type, 128)
  const userId = auth.chatgpt_user_id ?? auth.user_id
  if (
    (subject !== undefined && !isBoundedString(subject, 512))
    || !isBoundedString(accountId, 256)
    || !isBoundedString(userId, 512)
    || planType === undefined
  ) return null
  return {
    accountId,
    planType,
    subject: typeof subject === "string" ? subject : null,
    userId,
  }
}

function readJwtExpirationMs(value: unknown): number | null {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) return null
  const milliseconds = (value as number) * 1000
  return Number.isSafeInteger(milliseconds) ? milliseconds : null
}

function isCanonicalBase64Url(value: string): boolean {
  if (!value || value.length > MAX_TOKEN_BYTES || !/^[A-Za-z0-9_-]+$/u.test(value)) return false
  try {
    return Buffer.from(value, "base64url").toString("base64url") === value
  } catch {
    return false
  }
}

function isBoundedString(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= maxBytes
}

function optionalBoundedString(value: unknown, maxBytes: number): string | null | undefined {
  if (value === undefined || value === null) return null
  return isBoundedString(value, maxBytes) ? value : undefined
}

function isNullish(value: unknown): boolean {
  return value === undefined || value === null
}

function isNullishOrDate(value: unknown): boolean {
  return isNullish(value) || (
    typeof value === "string" && Number.isFinite(Date.parse(value))
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}
