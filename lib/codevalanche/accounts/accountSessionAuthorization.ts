import type { IdentityClaims } from "../session/sessionTypes.ts"
import { setCodevalancheAccountsRequestContext } from "./accountsDb.ts"
import type { AccountsSqlClient } from "./migrationRunner.ts"

export type CodevalancheAccountSessionAuthorizationResult =
  | { ok: true; role: string }
  | {
      ok: false
      reason:
        | "account_inactive"
        | "tenant_inactive"
        | "membership_inactive"
        | "membership_missing"
        | "roles_changed"
    }

type CodevalancheAccountSessionAuthorizationInput = Pick<
  IdentityClaims,
  "userId" | "tenantId" | "groups"
>

/**
 * Locks the authoritative authorization rows in the same transaction that
 * consumes a one-time login grant and signs the session. A suspension or
 * deletion transition therefore cannot commit between validation and issue.
 */
export async function lockCodevalancheAccountSessionAuthorization(
  client: AccountsSqlClient,
  input: CodevalancheAccountSessionAuthorizationInput,
): Promise<CodevalancheAccountSessionAuthorizationResult> {
  await setCodevalancheAccountsRequestContext(client, { appUserId: input.userId })
  const result = await client.query(
    `SELECT user_status,
            tenant_status,
            membership_status,
            membership_role
       FROM public.creator_lock_session_authorization($1::uuid, $2::uuid)`,
    [input.userId, input.tenantId],
  )
  if (result.rows.length !== 1) {
    return { ok: false, reason: "membership_missing" }
  }

  const row = result.rows[0] ?? {}
  if (row.user_status !== "active") {
    return { ok: false, reason: "account_inactive" }
  }
  if (row.tenant_status !== "active") {
    return { ok: false, reason: "tenant_inactive" }
  }
  if (row.membership_status !== "active") {
    return { ok: false, reason: "membership_inactive" }
  }

  const role = typeof row.membership_role === "string" ? row.membership_role : ""
  const claimedRoles = [...new Set(
    input.groups.filter((candidate) => typeof candidate === "string" && candidate.length > 0),
  )].sort()
  if (!role || claimedRoles.length !== 1 || claimedRoles[0] !== role) {
    return { ok: false, reason: "roles_changed" }
  }
  return { ok: true, role }
}
