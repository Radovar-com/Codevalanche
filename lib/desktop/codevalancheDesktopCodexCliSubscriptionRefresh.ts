/**
 * Who decides that a Codex subscription credential is finished (mandate 13.2 /
 * 13.4, lot D14).
 *
 * The premise this module replaces: `codevalancheDesktopCodexCliSanitizedAuth.ts`
 * turns an expired — or `exp`-less — access token into `reconnect_required`, and
 * `codexCliExternalAgentProvider.ts` refused the run on that verdict alone,
 * before the native Codex app-server had any opportunity to renew the account it
 * owns. An access token being past its expiry is not evidence that the ACCOUNT
 * is finished; it is evidence that a short-lived token is old. The native component
 * answers `account/read`, and that answer is the one to take.
 *
 * WHAT THIS MODULE DOES NOT DO: it performs no OAuth itself. Codevalanche holds
 * no token endpoint, mints nothing, and never writes a credential file. It asks
 * the NATIVE owner, scoped to the exact selected CODEX_HOME, to read its own
 * account with refresh enabled, and then re-reads the file the native owner
 * maintains. The verdict is whatever that file then says — native evidence from
 * the selected profile, which is what the mandate asked for. (A direct
 * file-backed token refresh is explicitly NOT adopted.)
 *
 * WHAT STAYS: the exact-account gate downstream is untouched, so a renewal that
 * came back as a different account still refuses. A credential whose refresh
 * token is absent, empty, or Codevalanche's own disabled sentinel is refused
 * here without contacting anything. One refresh per CODEX_HOME at a time: two
 * runs racing on the same profile share a single native attempt and the same
 * answer, because two concurrent refreshes of one OAuth credential is how a
 * still-valid refresh token gets spent twice and revoked.
 */

import { readFileSync } from "node:fs"
import path from "node:path"

import { inspectCodevalancheDesktopCodexCliManagedAuth, isCodevalancheDesktopCodexCliDisabledRefresh } from "./codevalancheDesktopCodexCliSanitizedAuth.ts"

/** Codevalanche's own non-network placeholder, written into isolated request homes. */

type CodevalancheDesktopCodexCliRefreshability =
  /** The access token is still valid; there is nothing to renew. */
  | { readonly state: "current" }
  /** Past expiry, and a real refresh credential exists for the native owner to use. */
  | { readonly state: "refreshable" }
  | {
    readonly state: "not_refreshable"
    readonly reason: "credential_invalid" | "credential_unsupported" | "refresh_disabled"
  }

function inspectCodevalancheDesktopCodexCliRefreshability(
  bytes: Buffer,
  nowMs = Date.now(),
): CodevalancheDesktopCodexCliRefreshability {
  const inspected = inspectCodevalancheDesktopCodexCliManagedAuth(bytes, nowMs)
  if (inspected.state === "ready") return { state: "current" }
  if (inspected.state === "unsupported") return { state: "not_refreshable", reason: "credential_unsupported" }
  // `invalid` already covers an absent, empty or oversized refresh token: the
  // document schema requires all four token fields as bounded strings, so a
  // credential that reaches `reconnect_required` is structurally whole and has
  // a non-empty refresh token. The only remaining disqualification is OUR OWN
  // sentinel, which by construction cannot talk to anything.
  if (inspected.state !== "reconnect_required") return { state: "not_refreshable", reason: "credential_invalid" }
  let refreshToken: unknown
  try {
    const document = JSON.parse(bytes.toString("utf8")) as { tokens?: { refresh_token?: unknown } }
    refreshToken = document?.tokens?.refresh_token
  } catch {
    return { state: "not_refreshable", reason: "credential_invalid" }
  }
  if (typeof refreshToken !== "string" || !refreshToken.trim()) {
    return { state: "not_refreshable", reason: "credential_invalid" }
  }
  if (isCodevalancheDesktopCodexCliDisabledRefresh(refreshToken)) {
    return { state: "not_refreshable", reason: "refresh_disabled" }
  }
  return { state: "refreshable" }
}

/** What the native owner answered about the account in one exact CODEX_HOME. */
type CodevalancheDesktopCodexCliNativeRefreshOutcome = {
  readonly authenticated: boolean
  readonly accountId: string | null
  /** Typed reason when the native owner could not renew; null on success. */
  readonly code: string | null
}

export type CodevalancheDesktopCodexCliNativeRefresh = (
  input: { readonly codexHome: string },
) => Promise<CodevalancheDesktopCodexCliNativeRefreshOutcome>

export type CodevalancheDesktopCodexCliSubscriptionRefreshOutcome = {
  readonly ok: boolean
  /** Null on refusal; the account the renewed credential belongs to on success. */
  readonly accountId: string | null
  /** False when the credential was already current, or was refused without asking. */
  readonly attemptedNativeRefresh: boolean
  readonly code: "codex_cli_reconnect_required" | "codex_cli_account_unavailable" | null
  readonly message: string | null
}

const RECONNECT_MESSAGE =
  "The Codex subscription session for the selected account has expired and could not be renewed. "
  + "Sign in again with the official Codex CLI for this account. Codevalanche did not start the run."

const UNAVAILABLE_MESSAGE =
  "The exact native Codex account for this run is unavailable. "
  + "Codevalanche did not select another profile or authentication route."

const inFlightRefreshes = new Map<string, Promise<CodevalancheDesktopCodexCliNativeRefreshOutcome>>()

/** Tests only: forget any in-flight native attempt. */
export function resetCodevalancheDesktopCodexCliSubscriptionRefreshForTests(): void {
  inFlightRefreshes.clear()
}

function refreshKey(codexHome: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(codexHome)
  return platform === "win32" ? resolved.toLowerCase() : resolved
}

/**
 * Renews the selected profile's subscription credential through its native
 * owner, exactly once per CODEX_HOME at a time, and reports what the file then
 * says. Never throws.
 */
export async function refreshCodevalancheDesktopCodexCliSubscriptionAuth(input: {
  readonly codexHome: string
  readonly refreshNativeAccount: CodevalancheDesktopCodexCliNativeRefresh
  readonly platform?: NodeJS.Platform
  readonly nowMs?: number
  readonly readAuthBytes?: (authFile: string) => Buffer
}): Promise<CodevalancheDesktopCodexCliSubscriptionRefreshOutcome> {
  const platform = input.platform ?? process.platform
  const authFile = path.join(path.resolve(input.codexHome), "auth.json")
  const readAuthBytes = input.readAuthBytes ?? ((file: string) => readFileSync(file))
  const read = (): Buffer | null => {
    try {
      return readAuthBytes(authFile)
    } catch {
      return null
    }
  }

  const before = read()
  if (!before) {
    return { ok: false, accountId: null, attemptedNativeRefresh: false, code: "codex_cli_account_unavailable", message: UNAVAILABLE_MESSAGE }
  }
  const refreshability = inspectCodevalancheDesktopCodexCliRefreshability(before, input.nowMs)
  if (refreshability.state === "current") {
    return { ok: true, accountId: null, attemptedNativeRefresh: false, code: null, message: null }
  }
  if (refreshability.state === "not_refreshable") {
    return {
      ok: false,
      accountId: null,
      attemptedNativeRefresh: false,
      // A credential nobody can renew is a reconnect, not a mystery — except an
      // unsupported auth mode, which is a route problem and keeps its own code.
      code: refreshability.reason === "credential_unsupported" ? "codex_cli_account_unavailable" : "codex_cli_reconnect_required",
      message: refreshability.reason === "credential_unsupported" ? UNAVAILABLE_MESSAGE : RECONNECT_MESSAGE,
    }
  }

  const key = refreshKey(input.codexHome, platform)
  let attempt = inFlightRefreshes.get(key)
  if (!attempt) {
    attempt = (async () => {
      try {
        return await input.refreshNativeAccount({ codexHome: path.resolve(input.codexHome) })
      } catch (error) {
        return {
          authenticated: false,
          accountId: null,
          code: error instanceof Error && error.message ? error.message : "codex_cli_native_refresh_failed",
        }
      } finally {
        inFlightRefreshes.delete(key)
      }
    })()
    inFlightRefreshes.set(key, attempt)
  }
  const native = await attempt

  // THE DECIDING EVIDENCE IS THE FILE THE NATIVE OWNER MAINTAINS, re-read after
  // it answered. `authenticated: true` with an untouched expired file renews
  // nothing, and must not start a run.
  const after = read()
  const renewed = after ? inspectCodevalancheDesktopCodexCliManagedAuth(after, input.nowMs) : null
  if (renewed?.state === "ready") {
    return { ok: true, accountId: renewed.accountId, attemptedNativeRefresh: true, code: null, message: null }
  }
  return {
    ok: false,
    accountId: null,
    attemptedNativeRefresh: true,
    code: native.authenticated && renewed?.state === "unsupported" ? "codex_cli_account_unavailable" : "codex_cli_reconnect_required",
    message: native.authenticated && renewed?.state === "unsupported" ? UNAVAILABLE_MESSAGE : RECONNECT_MESSAGE,
  }
}
