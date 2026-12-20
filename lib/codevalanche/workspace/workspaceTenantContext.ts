// DEPRECATED — legacy tenant-context shim retained for unmigrated paths and
// for the SessionContext projection (`projectSessionToTenantContext`) that
// allows store helpers to keep their old `tenantContext` shape. Authoritative
// authorization decisions for new code live in `lib/codevalanche/authorization/`,
// driven by `SessionContext.entitlements`. Do not add new role-based grant
// logic here; restrictions/role checks belong in the canonical layer.
import {
  CODEVALANCHE_LOCAL_TENANT_ID,
  CODEVALANCHE_LOCAL_USER_ID,
  getLocalCodevalancheWorkspaceTenantContext,
  peekCodevalancheWorkspaceTenantContextStore,
  type CodevalancheWorkspaceTenantContext,
} from "./workspaceTenantContextStore.ts"
import {
  normalizeRequestId,
  REQUEST_ID_HEADER,
} from "../../observability/requestId.ts"
import {
  isLocalDevFallbackAllowed,
  resolveCodevalancheIdentityAdapterName,
} from "../identity/adapterName.ts"
import {
  getActiveSessionContext,
  projectSessionToTenantContext,
} from "../session/SessionContext.ts"
import { readCodevalancheSessionCookieFromHeaders } from "../session/sessionCookie.ts"
import { verifyCodevalancheSessionSync } from "../session/sessionCrypto.ts"
import {
  CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER,
  normalizeCodevalancheAuthRoles,
  normalizeCodevalancheAuthSegment,
} from "./workspaceEnterpriseAuth.ts"

/**
 * THE AMBIENT STORE LIVES IN A LEAF MODULE, and this one re-exports it.
 *
 * The split is Lot 6, step 2: `lib/observability/logger.ts` wants exactly one of
 * these accessors, and importing this file for it dragged session crypto, cookie
 * parsing, durable revocation and enterprise-auth header policy into the eager
 * graph of every module that logs. The names below are unchanged, so no caller
 * had to move; see `workspaceTenantContextStore.ts` for the measurement and for
 * why there is still only one AsyncLocalStorage.
 */
export {
  CODEVALANCHE_LOCAL_TENANT_ID,
  CODEVALANCHE_LOCAL_USER_ID,
  getActiveCodevalancheWorkspaceTenantContext,
  getLocalCodevalancheWorkspaceTenantContext,
  runWithCodevalancheWorkspaceTenantContext,
  type CodevalancheWorkspaceTenantContext,
} from "./workspaceTenantContextStore.ts"

export function getCurrentCodevalancheWorkspaceTenantContext() {
  const tenantContext = peekCodevalancheWorkspaceTenantContextStore()
  if (tenantContext) {
    return tenantContext
  }
  if (process.env.NODE_ENV === "production") {
    throw new CodevalancheWorkspaceAuthError(
      "Tenant context required. Non-request contexts in production must call withSession or supply a system mutation policy.",
      401,
    )
  }
  if (!isLocalDevFallbackAllowed()) {
    throw new CodevalancheWorkspaceAuthError(
      "Codevalanche enterprise auth is required; tenant context is missing outside the request boundary.",
      401,
    )
  }
  return getLocalCodevalancheWorkspaceTenantContext()
}

export function resolveCodevalancheWorkspaceTenantContext(request?: Request): CodevalancheWorkspaceTenantContext {
  const adapter = resolveCodevalancheIdentityAdapterName()

  if (!request) {
    if (process.env.NODE_ENV === "production") {
      throw new CodevalancheWorkspaceAuthError(
        "Tenant context required. Non-request contexts in production must call withSession or supply a system mutation policy.",
        401,
      )
    }
    if (!isLocalDevFallbackAllowed()) {
      throw new CodevalancheWorkspaceAuthError(
        "Codevalanche enterprise auth is required; tenant context cannot fall back to local-dev without a request.",
        401,
      )
    }
    return getLocalCodevalancheWorkspaceTenantContext()
  }

  if (adapter === "enterprise-oidc") {
    // The shim cannot verify a bearer token here: OIDC verification is async
    // (JWKS) and this function is synchronous. But it does not have to. When
    // the caller already ran withSession the identity is DECIDED, and this
    // module's own deprecation note names projectSessionToTenantContext as
    // the shape store helpers keep. Projecting it is what unblocked the whole
    // /api/codevalanche-desktop/agent surface, which threw 401 for every
    // enterprise-oidc request.
    //
    // Still fail-closed with no session, and still only for a session the
    // ENTERPRISE OIDC provider issued: a session from another source is not
    // evidence about this request's bearer token.
    const session = getActiveSessionContext()
    if (session?.claims.source === "enterprise-oidc") {
      return projectSessionToTenantContext(session)
    }
    throw new CodevalancheWorkspaceAuthError(
      "Legacy tenant context cannot resolve enterprise-oidc identity; route must adopt withSession before serving this request.",
      401,
    )
  }

  if (adapter === "hmac-proxy" && request.headers.get(CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER) !== "1") {
    throw new CodevalancheWorkspaceAuthError(
      "Codevalanche enterprise auth is required; tenant session was not verified by middleware.",
      401,
    )
  }

  if (adapter === "local-dev" && !isLocalDevFallbackAllowed()) {
    throw new CodevalancheWorkspaceAuthError(
      "Codevalanche local-dev tenant fallback is not allowed in this environment; set CODEVALANCHE_IDENTITY_ADAPTER or CODEVALANCHE_ALLOW_LOCAL_DEV=1.",
      401,
    )
  }

  if (adapter === "desktop-cookie") {
    const sessionToken = readCodevalancheSessionCookieFromHeaders(request.headers)
    const sessionClaims = sessionToken ? verifyCodevalancheSessionSync(sessionToken) : null
    if (!sessionClaims) {
      throw new CodevalancheWorkspaceAuthError(
        "Codevalanche local-owner session is missing or expired.",
        401,
      )
    }
    return {
      tenantId: sessionClaims.tenantId,
      userId: sessionClaims.userId,
      roles: ["owner", "tenant_admin"],
      authProvider: sessionClaims.provider,
      requestId: normalizeRequestId(request.headers.get(REQUEST_ID_HEADER)) || undefined,
    }
  }

  const headerTenantId = normalizeCodevalancheAuthSegment(request.headers.get("x-codevalanche-tenant-id"))
  const headerUserId = normalizeCodevalancheAuthSegment(request.headers.get("x-codevalanche-user-id"))
  const requestId = normalizeRequestId(request.headers.get(REQUEST_ID_HEADER)) || undefined

  // No explicit identity headers: prefer the signed session cookie so server
  // components see the same identity as withSession API routes. Without this,
  // pages fall back to the local placeholder user and cannot load workspaces
  // owned by signed-in users (e.g. Google desktop sign-in).
  if (!headerUserId) {
    const sessionToken = readCodevalancheSessionCookieFromHeaders(request.headers)
    const sessionClaims = sessionToken ? verifyCodevalancheSessionSync(sessionToken) : null
    if (sessionClaims) {
      return {
        tenantId: sessionClaims.tenantId,
        userId: sessionClaims.userId,
        // Mirrors the grants LocalDevEntitlementsProvider issues for
        // cookie-authenticated users on this device.
        roles: ["owner", "tenant_admin"],
        authProvider: sessionClaims.provider,
        requestId,
      }
    }
  }

  return {
    tenantId: headerTenantId || CODEVALANCHE_LOCAL_TENANT_ID,
    userId: headerUserId || CODEVALANCHE_LOCAL_USER_ID,
    roles: normalizeCodevalancheAuthRoles(request.headers.get("x-codevalanche-roles")),
    authProvider: normalizeCodevalancheAuthSegment(request.headers.get(CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER)) || undefined,
    requestId,
  }
}

export function assertCodevalancheWorkspaceTenantAccess(input: {
  workspace: {
    tenantId: string
    ownerId: string
    projectContextId?: string | null
  }
  tenantContext?: CodevalancheWorkspaceTenantContext
}) {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  if (input.workspace.tenantId !== tenantContext.tenantId) {
    throw new CodevalancheWorkspaceAuthError("Workspace not found for current tenant.", 404)
  }

  const isProjectBound = Boolean(input.workspace.projectContextId)
  const tenantRoles = new Set(tenantContext.roles)

  if (
    tenantRoles.has("tenant_operator") ||
    tenantRoles.has("tenant_admin") ||
    tenantRoles.has("admin")
  ) {
    return
  }

  // Owner fallback only applies to unbound/personal workspaces. For
  // project-bound workspaces the ownerId never grants access at the
  // store-level boundary; access must come from a project role (which is
  // outside the legacy assertion's vocabulary and is therefore denied here).
  if (!isProjectBound && input.workspace.ownerId === tenantContext.userId) {
    return
  }

  throw new CodevalancheWorkspaceAuthError("Workspace access denied for current user.", 403)
}

export class CodevalancheWorkspaceAuthError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "CodevalancheWorkspaceAuthError"
    this.status = status
  }
}
