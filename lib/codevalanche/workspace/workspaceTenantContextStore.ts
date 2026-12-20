/**
 * The tenant context's AMBIENT STORE, and nothing else.
 *
 * WHY IT IS ITS OWN MODULE (Lot 6, step 2 of
 * PLAN-CONSOLIDAT-CODEVALANCHE-20260912.md). `workspaceTenantContext.ts` holds
 * two different things: the authority that DECIDES a tenant context from a
 * request — cookie parsing, signature verification, enterprise-auth headers,
 * the session projection — and the AsyncLocalStorage that merely carries the
 * decided value. The deciding half needs session crypto, durable revocation and
 * the identity adapter. The carrying half needs `node:async_hooks`.
 *
 * `lib/observability/logger.ts` needs only the carrying half: one accessor, read
 * once per log record, so a line can be stamped with the tenant it belongs to.
 * Importing the whole module for it meant that the most widely imported file in
 * the product pulled session crypto, cookie parsing, durable session revocation
 * and enterprise-auth header policy into the eager graph of EVERYTHING THAT LOGS.
 *
 * Measured on the sidecar's readiness path (`instrumentation.ts register()`,
 * `scripts/plan-20260912/lot6-startup-imports.mjs`): 50 modules and 273.3 KiB
 * before, 42 modules and 202 KiB after — and four of the modules the startup pin
 * had NAMED as forbidden were among the eight that left, because the pin matched
 * specifier text and every one of these is imported relatively.
 *
 * THERE IS STILL ONE STORE. The AsyncLocalStorage instance lives here and
 * `workspaceTenantContext.ts` re-exports these functions unchanged, so every
 * existing caller keeps its import and a value written through one name is read
 * through the other. Two instances would be the real failure mode — a logger that
 * silently stamped every line with no tenant — which is why the ALS is defined in
 * exactly one place and that place is the leaf.
 *
 * NOTHING AUTHORIZING LIVES HERE. Reading the ambient value is not a decision;
 * `getCurrentCodevalancheWorkspaceTenantContext`, which refuses when there is no
 * context, stays in the authority module with the refusal it throws.
 */
import { AsyncLocalStorage } from "node:async_hooks"

export const CODEVALANCHE_LOCAL_TENANT_ID = "local-dev"
export const CODEVALANCHE_LOCAL_USER_ID = "local-user"

export type CodevalancheWorkspaceTenantContext = {
  tenantId: string
  userId: string
  roles: string[]
  authProvider?: string
  requestId?: string
}

// One storage per process, not per bundled module copy: the scheduler enters this context in
// one chunk and workspace reads run in another (see lib/codevalanche/session/SessionContext.ts).
const TENANT_CONTEXT_STORAGE = Symbol.for("codevalanche.workspace.activeTenantContext.v1")
const tenantContextCells = globalThis as typeof globalThis & { [TENANT_CONTEXT_STORAGE]?: AsyncLocalStorage<CodevalancheWorkspaceTenantContext> }
const tenantContextStorage = tenantContextCells[TENANT_CONTEXT_STORAGE] ??= new AsyncLocalStorage<CodevalancheWorkspaceTenantContext>()

export function getLocalCodevalancheWorkspaceTenantContext(): CodevalancheWorkspaceTenantContext {
  return {
    tenantId: CODEVALANCHE_LOCAL_TENANT_ID,
    userId: CODEVALANCHE_LOCAL_USER_ID,
    roles: ["owner", "tenant_operator"],
  }
}

/** The ambient context, or null. Never a fallback: a reader that wants one asks for it. */
export function getActiveCodevalancheWorkspaceTenantContext(): CodevalancheWorkspaceTenantContext | null {
  return tenantContextStorage.getStore() || null
}

export function runWithCodevalancheWorkspaceTenantContext<T>(
  tenantContext: CodevalancheWorkspaceTenantContext,
  callback: () => T,
): T {
  return tenantContextStorage.run(tenantContext, callback)
}

/**
 * The raw store read, for the one caller that must distinguish "no context" from
 * "a context with falsy fields" — the authority module's own refusal path.
 */
export function peekCodevalancheWorkspaceTenantContextStore(): CodevalancheWorkspaceTenantContext | undefined {
  return tenantContextStorage.getStore()
}
