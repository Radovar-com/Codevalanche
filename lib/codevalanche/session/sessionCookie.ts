import { resolveCodevalancheIdentityAdapterName } from "../identity/adapterName.ts"
import { isCodevalancheDevelopmentRuntime } from "../runtimeMode.ts"
import { DESKTOP_SESSION_COOKIE_NAME } from "../../generated/contracts/wire-constants/wire-constants.ts"

/** Owner: desktop/src-tauri/src/proxy/policy.rs (SESSION_COOKIE_NAME). */
export const CODEVALANCHE_SESSION_COOKIE_NAME = DESKTOP_SESSION_COOKIE_NAME

/**
 * Whether the `codevalanche_session` cookie carries the `Secure` attribute.
 *
 * Dropping `Secure` used to require only that NODE_ENV was not literally
 * "production", so any runtime that had not set NODE_ENV minted session cookies
 * that a browser will send over plaintext http. The cleartext concession now
 * needs an explicit development or test declaration; unset gets `Secure`.
 */
export function shouldUseSecureCodevalancheSessionCookie(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
) {
  if (env.CODEVALANCHE_SERVICE_MODE === 'accounts') return true
  if (isCodevalancheDevelopmentRuntime(env)) return false
  return resolveCodevalancheIdentityAdapterName({
    CODEVALANCHE_IDENTITY_ADAPTER: env.CODEVALANCHE_IDENTITY_ADAPTER,
    CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH: env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH,
    CODEVALANCHE_ALLOW_LOCAL_DEV: env.CODEVALANCHE_ALLOW_LOCAL_DEV,
    NODE_ENV: env.NODE_ENV,
  }) !== "desktop-cookie"
}

/**
 * Reads the raw codevalanche_session token from a request's Cookie header.
 * Returns null when the cookie is absent.
 */
export function readCodevalancheSessionCookieFromHeaders(headers: Headers): string | null {
  const cookieHeader = headers.get("cookie")
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(";")) {
    const separatorIndex = part.indexOf("=")
    if (separatorIndex === -1) continue
    if (part.slice(0, separatorIndex).trim() === CODEVALANCHE_SESSION_COOKIE_NAME) {
      const rawValue = part.slice(separatorIndex + 1).trim()
      try {
        return decodeURIComponent(rawValue)
      } catch {
        return rawValue
      }
    }
  }
  return null
}

export function buildCodevalancheSessionCookieOptions(
  input: {
    maxAge?: number
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>
  } = {},
) {
  return {
    httpOnly: true,
    secure: shouldUseSecureCodevalancheSessionCookie(input.env),
    sameSite: "lax" as const,
    path: "/",
    ...(typeof input.maxAge === "number" ? { maxAge: input.maxAge } : {}),
  }
}
