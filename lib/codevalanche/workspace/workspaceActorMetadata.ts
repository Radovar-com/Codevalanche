import { getActiveSessionContext } from "../session/SessionContext.ts"
import type { CodevalancheWorkspaceSessionActorMetadata } from "./workspaceSchemas.ts"
import { getActiveCodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"

export function resolveWorkspaceSessionActorMetadata(): CodevalancheWorkspaceSessionActorMetadata {
  const session = getActiveSessionContext()
  if (session) {
    return {
      actorUserId: session.claims.userId,
      actorTenantId: session.claims.tenantId,
      requestId: session.request.requestId || "legacy:unknown",
      authProvider: session.claims.provider || session.claims.source,
      entitlementSource: session.entitlements.source,
    }
  }

  const tenantContext = getActiveCodevalancheWorkspaceTenantContext()
  if (tenantContext) {
    return {
      actorUserId: tenantContext.userId || "legacy:unknown",
      actorTenantId: tenantContext.tenantId || "legacy:unknown",
      requestId: tenantContext.requestId || "legacy:unknown",
      authProvider: tenantContext.authProvider || "legacy:unknown",
      entitlementSource: "legacy:unknown",
    }
  }

  return {
    actorUserId: "legacy:unknown",
    actorTenantId: "legacy:unknown",
    requestId: "legacy:unknown",
    authProvider: "legacy:unknown",
    entitlementSource: "legacy:unknown",
  }
}
