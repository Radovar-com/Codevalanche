import { normalizeCodevalancheAccountEmail } from "./emailNormalization.ts"
import type { AccountsSqlClient } from "./migrationRunner.ts"

type CodevalancheAccountUserStatus = "active" | "suspended" | "deletion_pending" | "deleted"

interface CodevalancheAccountMembership {
  tenantId: string
  role: string
  status: string
}

export interface CodevalancheAccountProvisioningInput {
  issuer: string
  subject: string
  provider: string
  email?: string | null
  emailVerified?: boolean
  displayName?: string | null
  isRefresh?: boolean
}

export interface CodevalancheAccountProvisioningResult {
  created: boolean
  userId: string
  tenantId: string | null
  userStatus: CodevalancheAccountUserStatus
  /** Status of the personal tenant; a suspended tenant blocks admission. */
  tenantStatus: string | null
  displayName: string | null
  email: string | null
  memberships: CodevalancheAccountMembership[]
}

export class CodevalancheAccountIdentityLinkRequiredError extends Error {
  readonly code = "identity_link_required"
  constructor() {
    super("A verified email already belongs to another Codevalanche account; linking must be explicit.")
    this.name = "CodevalancheAccountIdentityLinkRequiredError"
  }
}

class CodevalancheAccountNotFoundError extends Error {
  readonly code = "account_deleted"
  constructor() {
    super("The OIDC identity is no longer linked to a Codevalanche account.")
    this.name = "CodevalancheAccountNotFoundError"
  }
}

/**
 * First-login provisioning and repeat login run inside ONE narrow SECURITY
 * DEFINER procedure (`creator_provision_account`, migration 0003) owned by a
 * dedicated NOLOGIN role. The runtime role holds no INSERT/DELETE on the
 * identity tables and cannot grant itself the privileged context: unlike the
 * previous GUC-based approach, `current_user` is not settable by the caller.
 *
 * Concurrency safety still comes from database constraints —
 * UNIQUE(issuer, subject) dedupes identities, UNIQUE(personal_owner_user_id)
 * dedupes personal tenants — with the losing side of a race adopting the winner.
 */
export async function provisionCodevalancheAccountFromOidc(
  client: AccountsSqlClient,
  input: CodevalancheAccountProvisioningInput,
): Promise<CodevalancheAccountProvisioningResult> {
  const email = typeof input.email === "string" && input.email.trim().length > 0 ? input.email.trim() : null
  const emailVerified = input.emailVerified === true
  const displayName = typeof input.displayName === "string" && input.displayName.trim().length > 0
    ? input.displayName.trim()
    : null

  const result = await client.query(
    `SELECT created, user_id, tenant_id, user_status, display_name, account_email,
  membership_role, membership_status, tenant_status, outcome
FROM public.creator_provision_account($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      input.issuer,
      input.subject,
      input.provider,
      email,
      email ? normalizeCodevalancheAccountEmail(email) : null,
      emailVerified,
      displayName,
      input.isRefresh === true,
    ],
  )
  const row = result.rows[0]
  if (!row) {
    throw new Error("codevalanche accounts provisioning returned no result row")
  }
  const outcome = String(row.outcome)
  if (outcome === "identity_link_required") {
    // A verified address already owned by another account is never auto-linked.
    throw new CodevalancheAccountIdentityLinkRequiredError()
  }
  if (outcome === "account_not_found") {
    throw new CodevalancheAccountNotFoundError()
  }
  if (outcome !== "ok") {
    throw new Error(`codevalanche accounts provisioning failed: ${outcome}`)
  }

  const tenantId = row.tenant_id === null || row.tenant_id === undefined ? null : String(row.tenant_id)
  const memberships: CodevalancheAccountMembership[] = tenantId && row.membership_role
    ? [{
      tenantId,
      role: String(row.membership_role),
      status: String(row.membership_status ?? "active"),
    }]
    : []

  return {
    created: row.created === true,
    userId: String(row.user_id),
    tenantId,
    userStatus: String(row.user_status) as CodevalancheAccountUserStatus,
    tenantStatus: row.tenant_status === null || row.tenant_status === undefined
      ? null
      : String(row.tenant_status),
    displayName: row.display_name === null || row.display_name === undefined
      ? null
      : String(row.display_name),
    email: row.account_email === null || row.account_email === undefined
      ? email
      : String(row.account_email),
    memberships,
  }
}
