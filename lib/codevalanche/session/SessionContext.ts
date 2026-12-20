import { AsyncLocalStorage } from "node:async_hooks"

import type { CodevalancheWorkspaceTenantContext } from "../workspace/workspaceTenantContext.ts"
import type { SessionContext } from "./sessionTypes.ts"

// One storage per process, not per module copy. The production server bundles this module
// into many chunks (instrumentation and every route group); the background scheduler entered
// the session in its copy while admission read another, so scheduled automation runs were
// refused with backend_admission_durable_context_required (installed 0.2.8756, 5 Oct 2026).
// Same convention as the native provider context (codevalancheDesktopNativeRunTransport.ts).
const SESSION_STORAGE = Symbol.for("codevalanche.session.activeSessionContext.v1")
const sessionStorageCells = globalThis as typeof globalThis & { [SESSION_STORAGE]?: AsyncLocalStorage<SessionContext> }
const sessionStorage = sessionStorageCells[SESSION_STORAGE] ??= new AsyncLocalStorage<SessionContext>()

export function getActiveSessionContext(): SessionContext | null {
  return sessionStorage.getStore() || null
}

export function runWithSessionContext<T>(session: SessionContext, callback: () => T): T {
  return sessionStorage.run(session, callback)
}

export function projectSessionToTenantContext(session: SessionContext): CodevalancheWorkspaceTenantContext {
  return {
    tenantId: session.claims.tenantId,
    userId: session.claims.userId,
    roles: projectEntitlementsToLegacyRoles(session),
    authProvider: session.claims.provider || session.claims.source,
    requestId: session.request.requestId,
  }
}

function projectEntitlementsToLegacyRoles(session: SessionContext) {
  const legacyRoles = new Set<string>()
  for (const role of session.entitlements.globalRoles) {
    legacyRoles.add(role)
  }
  if (session.entitlements.globalRoles.includes("tenant_admin")) {
    legacyRoles.add("tenant_operator")
  }
  if (session.entitlements.globalRoles.includes("owner")) {
    legacyRoles.add("owner")
  }
  return [...legacyRoles]
}
