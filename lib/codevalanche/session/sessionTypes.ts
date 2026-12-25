export const IDENTITY_CLAIMS_SOURCES = [
  "local-dev",
  "hmac-proxy",
  "enterprise-oidc",
  // Real Codevalanche accounts admitted through the OIDC vertical: online sessions
  // backed by the account store, and offline-grace sessions minted from the
  // encrypted local snapshot with reduced capabilities. The legacy
  // google-oauth/dev-phone/dev-email demo sources were removed with their routes.
  "codevalanche-account",
  "supabase-account",
  "codevalanche-account-offline",
] as const

export type IdentityClaimsSource = (typeof IDENTITY_CLAIMS_SOURCES)[number]

export const ENTITLEMENTS_SOURCES = [
  "local-dev",
  "hmac-proxy",
  "enterprise-api",
  "database",
] as const

export type EntitlementsSource = (typeof ENTITLEMENTS_SOURCES)[number]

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

export const ENTITLEMENTS_GLOBAL_ROLES = [
  "owner",
  "tenant_admin",
  "tenant_operator",
  "editor",
  "viewer",
  "auditor",
] as const

export type EntitlementsGlobalRole = (typeof ENTITLEMENTS_GLOBAL_ROLES)[number]

export const ENTITLEMENTS_PROJECT_ROLES = [
  "admin",
  "editor",
  "viewer",
] as const

export type EntitlementsProjectRole = (typeof ENTITLEMENTS_PROJECT_ROLES)[number]

export interface EntitlementsConstraints {
  localDisabledActions: Action[]
  exportRateLimitPerHour: number | null
  maxConcurrentAgentRuns: number | null
}

export interface Entitlements {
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

export const SESSION_ACTIONS = [
  "workspace.read",
  "workspace.edit",
  "workspace.delete",
  "workspace.export",
  "workspace.preview",
  "spec.read",
  "spec.write",
  "spec.delete",
  "spec.restrict",
  "project_spec.read",
  "project_spec.write",
  "project_spec.delete",
  "agent.run",
  "tool.invoke",
  "audit.read",
  "admin.config_read",
  "admin.config_write",
  "desktop.settings_read",
  "desktop.settings_write",
] as const

export type Action = (typeof SESSION_ACTIONS)[number]

export interface WorkspaceResource {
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

export interface TenantResource {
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

type DecisionReason =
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
  reason: DecisionReason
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

export function isAction(value: unknown): value is Action {
  return typeof value === "string" && (SESSION_ACTIONS as readonly string[]).includes(value)
}

export function isEntitlementsGlobalRole(value: unknown): value is EntitlementsGlobalRole {
  return typeof value === "string" && (ENTITLEMENTS_GLOBAL_ROLES as readonly string[]).includes(value)
}

export function isEntitlementsProjectRole(value: unknown): value is EntitlementsProjectRole {
  return typeof value === "string" && (ENTITLEMENTS_PROJECT_ROLES as readonly string[]).includes(value)
}

export function isIdentityClaimsSource(value: unknown): value is IdentityClaimsSource {
  return typeof value === "string" && (IDENTITY_CLAIMS_SOURCES as readonly string[]).includes(value)
}

export function isEntitlementsSource(value: unknown): value is EntitlementsSource {
  return typeof value === "string" && (ENTITLEMENTS_SOURCES as readonly string[]).includes(value)
}

export function buildEmptyEntitlementsConstraints(): EntitlementsConstraints {
  return {
    localDisabledActions: [],
    exportRateLimitPerHour: null,
    maxConcurrentAgentRuns: null,
  }
}
