import assert from "node:assert/strict"
import test from "node:test"

import {
  ENTITLEMENTS_GLOBAL_ROLES,
  ENTITLEMENTS_PROJECT_ROLES,
  ENTITLEMENTS_SOURCES,
  IDENTITY_CLAIMS_SOURCES,
  SESSION_ACTIONS,
  buildEmptyEntitlementsConstraints,
  isAction,
  isEntitlementsGlobalRole,
  isEntitlementsProjectRole,
  isEntitlementsSource,
  isIdentityClaimsSource,
} from "../../lib/codevalanche/session/sessionTypes.ts"
import { ALL_CODEVALANCHE_ACTIONS, CODEVALANCHE_ACTIONS } from "../../lib/codevalanche/authorization/actions.ts"

test("session canonical actions cover the required Codevalanche surface", () => {
  const expected = new Set([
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
  ])

  assert.equal(SESSION_ACTIONS.length, expected.size)
  for (const action of SESSION_ACTIONS) {
    assert.equal(expected.has(action), true, `Unexpected action ${action}`)
    assert.equal(isAction(action), true)
  }
  assert.equal(isAction("workspace.unknown"), false)
  assert.equal(ALL_CODEVALANCHE_ACTIONS, SESSION_ACTIONS)
  for (const action of Object.values(CODEVALANCHE_ACTIONS)) {
    assert.equal(expected.has(action), true)
  }
})

test("identity claims sources are generic and bounded", () => {
  assert.deepEqual([...IDENTITY_CLAIMS_SOURCES].sort(), [
    "codevalanche-account",
    "codevalanche-account-offline",
    "enterprise-oidc",
    "hmac-proxy",
    "local-dev",
    "supabase-account",
  ])
  for (const source of IDENTITY_CLAIMS_SOURCES) {
    assert.equal(isIdentityClaimsSource(source), true)
  }
  assert.equal(isIdentityClaimsSource("enterprise-api"), false, "enterprise-api is not a valid identity source")
  assert.equal(isIdentityClaimsSource("forgerock"), false)
  assert.equal(isIdentityClaimsSource("supabase-account-unverified"), false)
  assert.equal(isIdentityClaimsSource(""), false)
})

test("entitlements sources are generic and bounded", () => {
  assert.deepEqual([...ENTITLEMENTS_SOURCES].sort(), ["database", "enterprise-api", "hmac-proxy", "local-dev"])
  for (const source of ENTITLEMENTS_SOURCES) {
    assert.equal(isEntitlementsSource(source), true)
  }
  assert.equal(isEntitlementsSource("enterprise-oidc"), false, "enterprise-oidc is not a valid entitlements source")
})

test("entitlements role enums are exhaustive and validated", () => {
  for (const role of ENTITLEMENTS_GLOBAL_ROLES) {
    assert.equal(isEntitlementsGlobalRole(role), true)
  }
  assert.equal(isEntitlementsGlobalRole("ceo"), false)
  for (const role of ENTITLEMENTS_PROJECT_ROLES) {
    assert.equal(isEntitlementsProjectRole(role), true)
  }
  assert.equal(isEntitlementsProjectRole("approver"), false)
})

test("empty constraints initializer returns nullable shape, not undefined", () => {
  const constraints = buildEmptyEntitlementsConstraints()
  assert.deepEqual(constraints.localDisabledActions, [])
  assert.equal(constraints.exportRateLimitPerHour, null)
  assert.equal(constraints.maxConcurrentAgentRuns, null)
})
