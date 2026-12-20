import { getActiveSessionContext } from "../../../../../lib/codevalanche/session/SessionContext.ts"
import { publishCodevalancheDesktopIdentityChange } from "./codevalancheDesktopIdentityChanges.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

/**
 * Which signed-in identity a desktop agent run is executing under, so a change
 * of that identity can end it.
 *
 * C7/F3 (mandate 2026-09-13, lot D8). Authority for a run was decided per HTTP
 * request, but the harness child and the SSE loop outlive the request that
 * started them. `sign_out`
 * (`desktop/src-tauri/src/commands/authorities/account_auth.rs:1122-1144`) only
 * flipped shell state, and no caller of
 * `abortCodevalancheDesktopActiveAgentRun` was a sign-out or account-switch
 * handler — so after switching from A to B, A's run kept executing in A's
 * workspace with the credentials captured at start
 * (`codevalancheDesktopRunCredentialScope.ts:20`), while B's `cancel` was
 * refused by the run-scope guard. The only way to stop it was the machine-level
 * end-run or killing the sidecar.
 *
 * This is the desktop counterpart of what the remote bridge already does:
 * `mobile_bridge.rs:1253-1302` closes a live transport when the account
 * principal changes, and keeps it when the frame names the SAME principal.
 * The same rule is applied here — a re-login of the same identity, or a boot
 * restore, leaves a legitimately restored run alone.
 *
 * Deliberately NOT an authority: nothing here grants anything. It records who
 * a running turn belongs to and offers one way to end it.
 */

export type CodevalancheDesktopAgentRunPrincipal = {
  readonly tenantId: string
  readonly userId: string
}

type CodevalancheDesktopAgentRunIdentityEntry = {
  readonly runId: string
  readonly principal: string
  readonly abort: () => void
  readonly registeredAt: string
}

type CodevalancheDesktopAgentRunIdentityGlobal = typeof globalThis & {
  __codevalancheDesktopAgentRunIdentities?: Map<symbol, CodevalancheDesktopAgentRunIdentityEntry>
  __codevalancheDesktopAgentRevokedRunIds?: Set<string>
}

function identities(): Map<symbol, CodevalancheDesktopAgentRunIdentityEntry> {
  const runtimeGlobal = globalThis as CodevalancheDesktopAgentRunIdentityGlobal
  runtimeGlobal.__codevalancheDesktopAgentRunIdentities ??= new Map()
  return runtimeGlobal.__codevalancheDesktopAgentRunIdentities
}

function revokedRunIds(): Set<string> {
  const runtimeGlobal = globalThis as CodevalancheDesktopAgentRunIdentityGlobal
  runtimeGlobal.__codevalancheDesktopAgentRevokedRunIds ??= new Set()
  return runtimeGlobal.__codevalancheDesktopAgentRevokedRunIds
}

/** `tenant/user`, the same shape the bridge compares (`mobile_bridge.rs:1258-1263`). */
function buildCodevalancheDesktopAgentRunPrincipal(
  principal: CodevalancheDesktopAgentRunPrincipal | null | undefined,
): string | null {
  const tenantId = principal?.tenantId?.trim() || ""
  const userId = principal?.userId?.trim() || ""
  if (!tenantId || !userId) return null
  return `${tenantId}/${userId}`
}

/** The identity of the request this run is being driven by, or null outside one. */
function readActiveCodevalancheDesktopAgentRunPrincipal(): string | null {
  const session = getActiveSessionContext()
  if (!session) return null
  return buildCodevalancheDesktopAgentRunPrincipal({
    tenantId: session.claims.tenantId,
    userId: session.claims.userId,
  })
}

/**
 * Bind one in-flight turn to the identity driving it. Returns the release.
 *
 * A registration with no identity to read — no active session — is not made:
 * an entry that cannot be compared with an account change would either never be
 * ended or be ended by every change, and neither is a decision.
 */
export function registerCodevalancheDesktopAgentRunIdentity(input: {
  readonly runId: string
  readonly abort: () => void
  readonly principal?: CodevalancheDesktopAgentRunPrincipal | string | null
  readonly now?: () => string
}): () => void {
  const runId = input.runId.trim()
  const principal = typeof input.principal === "string"
    ? input.principal.trim() || null
    : input.principal === undefined
      ? readActiveCodevalancheDesktopAgentRunPrincipal()
      : buildCodevalancheDesktopAgentRunPrincipal(input.principal)
  if (!runId || !principal) return () => undefined
  // A new turn for this run under a readable identity is a fresh statement of
  // ownership: a run legitimately restored after a re-login must not inherit
  // the revocation that ended its previous turn.
  revokedRunIds().delete(runId)
  const key = Symbol(runId)
  identities().set(key, {
    runId,
    principal,
    abort: input.abort,
    registeredAt: (input.now ?? (() => new Date().toISOString()))(),
  })
  return () => {
    identities().delete(key)
  }
}

/** Whether this run's identity went away while it was still executing. */
export function isCodevalancheDesktopAgentRunIdentityRevoked(runId: string): boolean {
  return revokedRunIds().has(runId.trim())
}

function revoke(shouldRevoke: (entry: CodevalancheDesktopAgentRunIdentityEntry) => boolean): string[] {
  const ended: string[] = []
  for (const [key, entry] of [...identities()]) {
    if (!shouldRevoke(entry)) continue
    revokedRunIds().add(entry.runId)
    identities().delete(key)
    ended.push(entry.runId)
    try {
      entry.abort()
    } catch {
      // Ending a turn must never fail the account change that asked for it.
      reportLegacyClaudeFailure("abort-revoked-run")
    }
  }
  return ended
}

/**
 * The identity in the session that is being signed out stops owning anything.
 * Called by `POST /api/codevalanche/auth/logout` — the endpoint the shell's
 * `sign_out` actually reaches (`account_auth_backend.rs:628`).
 */
export function revokeCodevalancheDesktopAgentRunsForSignedOutIdentity(
  principal: CodevalancheDesktopAgentRunPrincipal | null | undefined,
): string[] {
  const signedOut = buildCodevalancheDesktopAgentRunPrincipal(principal)
  if (!signedOut) return []
  publishCodevalancheDesktopIdentityChange({ kind: "signed_out", principal: principal! })
  return revoke((entry) => entry.principal === signedOut)
}

/**
 * A session was just issued for this identity, so only its own turns may
 * continue. Called by `POST /api/codevalanche/auth/oidc/session`, which is
 * where both a sign-in and `switch_account` install the new cookie.
 *
 * A frame naming the SAME principal — a re-login, a boot restore — revokes
 * nothing, exactly as `mobile_bridge.rs:1280-1292` keeps a working transport.
 */
export function revokeCodevalancheDesktopAgentRunsForAdmittedIdentity(
  principal: CodevalancheDesktopAgentRunPrincipal | null | undefined,
): string[] {
  const admitted = buildCodevalancheDesktopAgentRunPrincipal(principal)
  if (!admitted) return []
  publishCodevalancheDesktopIdentityChange({ kind: "admitted", principal: principal! })
  return revoke((entry) => entry.principal !== admitted)
}

/** Diagnostics and test isolation only. */
export function listCodevalancheDesktopAgentRunIdentities(): Array<{
  runId: string
  principal: string
  registeredAt: string
}> {
  return [...identities().values()].map((entry) => ({
    runId: entry.runId,
    principal: entry.principal,
    registeredAt: entry.registeredAt,
  }))
}

export function resetCodevalancheDesktopAgentRunIdentityRegistry(): void {
  identities().clear()
  revokedRunIds().clear()
}
