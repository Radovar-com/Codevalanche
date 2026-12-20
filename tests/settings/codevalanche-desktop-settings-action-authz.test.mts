import assert from "node:assert/strict"
import test from "node:test"

import { AuthorizationService } from "../../lib/codevalanche/authorization/AuthorizationService.ts"
import {
  buildEmptyEntitlementsConstraints,
  type Action,
  type Entitlements,
  type EntitlementsGlobalRole,
  type Resource,
  type SessionContext,
} from "../../lib/codevalanche/session/sessionTypes.ts"

const TENANT = "tenant-1"
const ADMIN_RESOURCE: Resource = { kind: "admin", tenantId: TENANT }
const TENANT_RESOURCE: Resource = { kind: "tenant", tenantId: TENANT }

function buildSession(input: {
  roles: EntitlementsGlobalRole[]
  localDisabledActions?: Action[]
}): SessionContext {
  const entitlements: Entitlements = {
    tenantId: TENANT,
    userId: "user-1",
    globalRoles: input.roles,
    projectRoles: {},
    apps: ["codevalanche"],
    constraints: {
      ...buildEmptyEntitlementsConstraints(),
      localDisabledActions: input.localDisabledActions ?? [],
    },
    fetchedAt: new Date().toISOString(),
    validUntil: new Date(Date.now() + 60_000).toISOString(),
    source: "database",
    sourceVersion: null,
  }
  return {
    claims: {
      tenantId: TENANT,
      userId: "user-1",
      groups: input.roles,
      provider: "http://127.0.0.1:8080/realms/creator",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      source: "codevalanche-account",
      sourceVersion: null,
    },
    entitlements,
    request: { requestId: "req-1", requestPath: "/api/codevalanche-desktop/settings" },
  }
}

test("desktop settings actions demand the admin-shaped resource", () => {
  const service = new AuthorizationService()
  const session = buildSession({ roles: ["owner", "tenant_admin"] })

  const wrongShape = service.decide(session, "desktop.settings_read", TENANT_RESOURCE)
  assert.equal(wrongShape.allowed, false)

  const rightShape = service.decide(session, "desktop.settings_read", ADMIN_RESOURCE)
  assert.equal(rightShape.allowed, true)
})

test("desktop settings writes require a machine-changing role; reads stay open", () => {
  const service = new AuthorizationService()

  const auditor = buildSession({ roles: ["auditor"] })
  assert.equal(service.decide(auditor, "desktop.settings_read", ADMIN_RESOURCE).allowed, true)
  assert.equal(service.decide(auditor, "desktop.settings_write", ADMIN_RESOURCE).allowed, false)

  const viewer = buildSession({ roles: ["viewer"] })
  assert.equal(service.decide(viewer, "desktop.settings_read", ADMIN_RESOURCE).allowed, true)
  assert.equal(service.decide(viewer, "desktop.settings_write", ADMIN_RESOURCE).allowed, false)

  // Enterprise content editors never gained machine-state authority under
  // admin.config_write and must not gain it here (CLI maintenance RBAC pin).
  const editor = buildSession({ roles: ["editor"] })
  assert.equal(service.decide(editor, "desktop.settings_read", ADMIN_RESOURCE).allowed, true)
  assert.equal(service.decide(editor, "desktop.settings_write", ADMIN_RESOURCE).allowed, false)

  const owner = buildSession({ roles: ["owner"] })
  assert.equal(service.decide(owner, "desktop.settings_write", ADMIN_RESOURCE).allowed, true)

  const roleless = buildSession({ roles: [] })
  assert.equal(service.decide(roleless, "desktop.settings_read", ADMIN_RESOURCE).allowed, true)
  assert.equal(service.decide(roleless, "desktop.settings_write", ADMIN_RESOURCE).allowed, false)
})

test("local constraints still bite the desktop settings actions when explicitly disabled", () => {
  // The allow above must not bypass the constraint mechanism: a deployment
  // that disables these actions locally gets a deny, proving enforcement is
  // the constraint list, not a hardcoded allow.
  const service = new AuthorizationService()
  const constrained = buildSession({
    roles: ["owner", "tenant_admin"],
    localDisabledActions: ["desktop.settings_read", "desktop.settings_write"],
  })

  const read = service.decide(constrained, "desktop.settings_read", ADMIN_RESOURCE)
  assert.equal(read.allowed, false)
  assert.equal(read.allowed === false && read.reason, "local-constraint")

  const write = service.decide(constrained, "desktop.settings_write", ADMIN_RESOURCE)
  assert.equal(write.allowed, false)
})

test("cross-tenant desktop settings requests are refused before any grant evaluation", () => {
  const service = new AuthorizationService()
  const session = buildSession({ roles: ["owner", "tenant_admin"] })
  const foreign = service.decide(session, "desktop.settings_read", { kind: "admin", tenantId: "tenant-2" })
  assert.equal(foreign.allowed, false)
  assert.equal(foreign.allowed === false && foreign.reason, "cross-tenant")
})
