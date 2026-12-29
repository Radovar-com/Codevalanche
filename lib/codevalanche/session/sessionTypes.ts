export type IdentityClaimsSource =
  | "local-dev"
  | "hmac-proxy"
  | "enterprise-oidc"
  // Real Codevalanche accounts admitted through the OIDC vertical: online sessions
  // backed by the account store, and offline-grace sessions minted from the
  // encrypted local snapshot with reduced capabilities. The legacy
  // google-oauth/dev-phone/dev-email demo sources were removed with their routes.
  | "codevalanche-account"
  | "supabase-account"
  | "codevalanche-account-offline"

export type EntitlementsSource =
  | "local-dev"
  | "hmac-proxy"
  | "enterprise-api"
  | "database"

/** The account a stored copy or a read belongs to: one tenant and one user. */
export type CodevalancheAccountSubject = { readonly tenantId: string; readonly userId: string }

export interface IdentityClaims {
  idpSessionId?: string
  authTime?: number
  tenantId: string
  userId: string
  email?: string | null
  displayName?: string | null
  avatarUrl?: string | null
  groups: string[]
  provider: string
  expiresAt: string
  source: IdentityClaimsSource
  sourceVersion?: string | null
}

type EntitlementsGlobalRole =
  | "owner"
  | "tenant_admin"
  | "tenant_operator"
  | "editor"
  | "viewer"
  | "auditor"

type EntitlementsProjectRole =
  | "admin"
  | "editor"
  | "viewer"

export interface EntitlementsConstraints {
  localDisabledActions: Action[]
  exportRateLimitPerHour: number | null
  maxConcurrentAgentRuns: number | null
}

interface Entitlements {
  tenantId: string
  userId: string
  globalRoles: EntitlementsGlobalRole[]
  projectRoles: Record<string, EntitlementsProjectRole[]>
  apps: string[]
  constraints: EntitlementsConstraints
  fetchedAt: string
  validUntil: string
  source: EntitlementsSource
  sourceVersion?: string | null
}

export type Action =
  | "workspace.read"
  | "workspace.edit"
  | "workspace.delete"
  | "workspace.export"
  | "workspace.preview"
  | "spec.read"
  | "spec.write"
  | "spec.delete"
  | "spec.restrict"
  | "project_spec.read"
  | "project_spec.write"
  | "project_spec.delete"
  | "agent.run"
  | "tool.invoke"
  | "audit.read"
  | "admin.config_read"
  | "admin.config_write"
  | "desktop.settings_read"
  | "desktop.settings_write"

interface WorkspaceResource {
  kind: "workspace"
  tenantId: string
  ownerId: string
  workspaceId: string
  projectContextId: string | null
}

interface SpecResource {
  kind: "spec"
  tenantId: string
  ownerId: string
  specId: string
  workspaceId: string | null
  projectContextId?: string | null
}

interface ProjectSpecResource {
  kind: "project_spec"
  tenantId: string
  projectContextId: string
  specId: string
  ownerId: string | null
}

interface ProjectResource {
  kind: "project"
  tenantId: string
  projectContextId: string
}

interface TenantResource {
  kind: "tenant"
  tenantId: string
}

interface AuditResource {
  kind: "audit"
  tenantId: string
}

interface AdminResource {
  kind: "admin"
  tenantId: string
}

export type Resource =
  | WorkspaceResource
  | SpecResource
  | ProjectSpecResource
  | ProjectResource
  | TenantResource
  | AuditResource
  | AdminResource

export type DecisionStatus = 200 | 401 | 403 | 404

type EntitlementReason =
  | "allowed"
  | "cross-tenant"
  | "insufficient-rights"
  | "local-constraint"
  | "missing-claims"
  | "entitlements-stale"
  | "unsupported"

export interface Decision {
  allowed: boolean
  status: DecisionStatus
  reason: EntitlementReason
  detail?: string
}

interface SessionRequestContext {
  requestId: string
  requestPath: string | null
  ipAddress?: string | null
  userAgent?: string | null
}

export interface SessionContext {
  claims: IdentityClaims
  entitlements: Entitlements
  request: SessionRequestContext
}
