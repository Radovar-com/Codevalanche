import assert from "node:assert/strict"
import test from "node:test"

import { AuthorizationService } from "../../lib/codevalanche/authorization/AuthorizationService.ts"
import {
  buildEmptyEntitlementsConstraints,
  type Action,
  type Entitlements,
  type EntitlementsGlobalRole,
  type EntitlementsProjectRole,
  type IdentityClaims,
  type Resource,
  type SessionContext,
} from "../../lib/codevalanche/session/sessionTypes.ts"

// NOW_ISO is a synthetic timestamp used as `fetchedAt` / `validUntil` on
// constructed entitlements. AuthorizationService never compares these against
// the real clock, so any stable ISO string would do; we use the current test
// run instant to avoid pinning the suite to a fixed calendar date.
const NOW_ISO = new Date().toISOString()

function buildClaims(overrides: Partial<IdentityClaims> = {}): IdentityClaims {
  return {
    tenantId: "bank-a",
    userId: "user-1",
    email: null,
    displayName: null,
    groups: [],
    provider: "enterprise-idp",
    expiresAt: NOW_ISO,
    source: "hmac-proxy",
    sourceVersion: null,
    ...overrides,
  }
}

function buildEntitlements(input: {
  tenantId?: string
  userId?: string
  globalRoles?: EntitlementsGlobalRole[]
  projectRoles?: Record<string, EntitlementsProjectRole[]>
  localDisabledActions?: Action[]
}): Entitlements {
  const constraints = buildEmptyEntitlementsConstraints()
  if (input.localDisabledActions) {
    constraints.localDisabledActions = input.localDisabledActions
  }
  return {
    tenantId: input.tenantId || "bank-a",
    userId: input.userId || "user-1",
    globalRoles: input.globalRoles || [],
    projectRoles: input.projectRoles || {},
    apps: ["codevalanche"],
    constraints,
    fetchedAt: NOW_ISO,
    validUntil: NOW_ISO,
    source: "hmac-proxy",
    sourceVersion: null,
  }
}

function buildSession(input: {
  claims?: Partial<IdentityClaims>
  globalRoles?: EntitlementsGlobalRole[]
  projectRoles?: Record<string, EntitlementsProjectRole[]>
  localDisabledActions?: Action[]
}): SessionContext {
  const claims = buildClaims(input.claims)
  return {
    claims,
    entitlements: buildEntitlements({
      tenantId: claims.tenantId,
      userId: claims.userId,
      globalRoles: input.globalRoles,
      projectRoles: input.projectRoles,
      localDisabledActions: input.localDisabledActions,
    }),
    request: {
      requestId: "req_test_1",
      requestPath: "/api/codevalanche/workspaces/ws_1",
    },
  }
}

function unboundWorkspace(overrides: Partial<Extract<Resource, { kind: "workspace" }>> = {}): Resource {
  return {
    kind: "workspace",
    tenantId: "bank-a",
    ownerId: "user-1",
    workspaceId: "ws_1",
    projectContextId: null,
    ...overrides,
  }
}

function projectWorkspace(projectContextId: string, overrides: Partial<Extract<Resource, { kind: "workspace" }>> = {}): Resource {
  return {
    kind: "workspace",
    tenantId: "bank-a",
    ownerId: "owner-2",
    workspaceId: "ws_2",
    projectContextId,
    ...overrides,
  }
}

const service = new AuthorizationService()

test("owner can read and edit own unbound workspace", () => {
  const session = buildSession({ globalRoles: ["owner"] })
  for (const action of ["workspace.read", "workspace.edit", "workspace.preview"] as Action[]) {
    const decision = service.decide(session, action, unboundWorkspace())
    assert.equal(decision.allowed, true, `Expected ${action} allowed for owner, got ${decision.reason}`)
  }
})

test("same-tenant non-owner cannot edit unbound workspace", () => {
  const session = buildSession({
    claims: { userId: "intruder" },
    globalRoles: ["editor"],
  })
  const decision = service.decide(session, "workspace.edit", unboundWorkspace())
  assert.equal(decision.allowed, false)
  assert.equal(decision.status, 403)
  assert.equal(decision.reason, "insufficient-rights")
})

test("cross-tenant access is denied with 404 not-found semantics", () => {
  const session = buildSession({ globalRoles: ["tenant_admin"] })
  const otherTenantWorkspace: Resource = {
    kind: "workspace",
    tenantId: "bank-b",
    ownerId: "user-x",
    workspaceId: "ws_other",
    projectContextId: null,
  }
  const decision = service.decide(session, "workspace.read", otherTenantWorkspace)
  assert.equal(decision.allowed, false)
  assert.equal(decision.status, 404)
  assert.equal(decision.reason, "cross-tenant")
})

test("tenant_admin can act inside tenant across read/edit/export/delete/agent/tool", () => {
  const session = buildSession({
    claims: { userId: "admin-user" },
    globalRoles: ["tenant_admin"],
  })
  const actions: Action[] = [
    "workspace.read",
    "workspace.edit",
    "workspace.export",
    "workspace.delete",
    "workspace.preview",
    "agent.run",
    "tool.invoke",
  ]
  for (const action of actions) {
    const decision = service.decide(session, action, unboundWorkspace({ ownerId: "someone-else" }))
    assert.equal(decision.allowed, true, `tenant_admin should be allowed for ${action}`)
  }
})

test("auditor can read but cannot edit or export", () => {
  const session = buildSession({
    claims: { userId: "auditor-user" },
    globalRoles: ["auditor"],
  })
  const allowed: Action[] = ["workspace.read", "workspace.preview"]
  for (const action of allowed) {
    const decision = service.decide(session, action, unboundWorkspace({ ownerId: "someone-else" }))
    assert.equal(decision.allowed, true, `auditor should read ${action}`)
  }
  const denied: Action[] = ["workspace.edit", "workspace.export", "tool.invoke", "agent.run"]
  for (const action of denied) {
    const decision = service.decide(session, action, unboundWorkspace({ ownerId: "someone-else" }))
    assert.equal(decision.allowed, false, `auditor should be denied ${action}`)
    assert.equal(decision.status, 403)
  }
})

test("project editor can edit project-bound workspace; project viewer cannot", () => {
  const editorSession = buildSession({
    claims: { userId: "editor-user" },
    projectRoles: { prj_alpha: ["editor"] },
  })
  const editorDecision = service.decide(editorSession, "workspace.edit", projectWorkspace("prj_alpha"))
  assert.equal(editorDecision.allowed, true)

  const viewerSession = buildSession({
    claims: { userId: "viewer-user" },
    projectRoles: { prj_alpha: ["viewer"] },
  })
  const viewerEdit = service.decide(viewerSession, "workspace.edit", projectWorkspace("prj_alpha"))
  assert.equal(viewerEdit.allowed, false)
  assert.equal(viewerEdit.status, 403)
  const viewerRead = service.decide(viewerSession, "workspace.read", projectWorkspace("prj_alpha"))
  assert.equal(viewerRead.allowed, true)
})

test("project admin can delete project-bound workspace", () => {
  const adminSession = buildSession({
    claims: { userId: "admin-user" },
    projectRoles: { prj_alpha: ["admin"] },
  })
  const decision = service.decide(adminSession, "workspace.delete", projectWorkspace("prj_alpha"))
  assert.equal(decision.allowed, true)
})

test("workspace owner without project role cannot edit, export, or delete a project-bound workspace", () => {
  const ownerSession = buildSession({
    claims: { userId: "owner-of-ws" },
    globalRoles: ["owner"],
    projectRoles: {},
  })
  const ownedProjectWs = projectWorkspace("prj_alpha", { ownerId: "owner-of-ws" })

  for (const action of ["workspace.edit", "workspace.export", "workspace.delete"] as Action[]) {
    const decision = service.decide(ownerSession, action, ownedProjectWs)
    assert.equal(
      decision.allowed,
      false,
      `Workspace owner must not be granted ${action} on a project-bound workspace without a project role`,
    )
    assert.equal(decision.status, 403)
    assert.equal(decision.reason, "insufficient-rights")
  }

  const previewDecision = service.decide(ownerSession, "workspace.preview", ownedProjectWs)
  assert.equal(
    previewDecision.allowed,
    false,
    "Workspace owner must not be granted preview on a project-bound workspace without a project role",
  )
  assert.equal(previewDecision.status, 403)
})

test("workspace owner WITH project editor role can edit and export project-bound workspace", () => {
  const ownerEditorSession = buildSession({
    claims: { userId: "owner-of-ws" },
    projectRoles: { prj_alpha: ["editor"] },
  })
  const ownedProjectWs = projectWorkspace("prj_alpha", { ownerId: "owner-of-ws" })

  for (const action of ["workspace.edit", "workspace.export", "workspace.read", "workspace.preview"] as Action[]) {
    const decision = service.decide(ownerEditorSession, action, ownedProjectWs)
    assert.equal(decision.allowed, true, `Project editor (also owner) should be allowed ${action}`)
  }
  const deleteDecision = service.decide(ownerEditorSession, "workspace.delete", ownedProjectWs)
  assert.equal(deleteDecision.allowed, false, "Project editor still cannot delete even if also owner")
})

test("unbound workspace falls back to ownerId when no global or project role grants access", () => {
  const ownerSession = buildSession({
    claims: { userId: "user-1" },
    globalRoles: [],
  })
  const decision = service.decide(ownerSession, "workspace.edit", unboundWorkspace({ ownerId: "user-1" }))
  assert.equal(decision.allowed, true)

  const nonOwnerSession = buildSession({
    claims: { userId: "user-2" },
    globalRoles: [],
  })
  const denied = service.decide(nonOwnerSession, "workspace.edit", unboundWorkspace({ ownerId: "user-1" }))
  assert.equal(denied.allowed, false)
  assert.equal(denied.status, 403)
})

test("audit.read requires auditor or tenant_admin", () => {
  const editorSession = buildSession({ globalRoles: ["editor"] })
  const auditDecisionForEditor = service.decide(editorSession, "audit.read", {
    kind: "audit",
    tenantId: "bank-a",
  })
  assert.equal(auditDecisionForEditor.allowed, false)

  const auditorSession = buildSession({ globalRoles: ["auditor"] })
  const auditDecisionForAuditor = service.decide(auditorSession, "audit.read", {
    kind: "audit",
    tenantId: "bank-a",
  })
  assert.equal(auditDecisionForAuditor.allowed, true)

  const adminSession = buildSession({ globalRoles: ["tenant_admin"] })
  const auditDecisionForAdmin = service.decide(adminSession, "audit.read", {
    kind: "audit",
    tenantId: "bank-a",
  })
  assert.equal(auditDecisionForAdmin.allowed, true)
})

test("admin.config_write requires tenant_admin", () => {
  const editorSession = buildSession({ globalRoles: ["editor"] })
  const editorDecision = service.decide(editorSession, "admin.config_write", {
    kind: "admin",
    tenantId: "bank-a",
  })
  assert.equal(editorDecision.allowed, false)

  const adminSession = buildSession({ globalRoles: ["tenant_admin"] })
  const adminDecision = service.decide(adminSession, "admin.config_write", {
    kind: "admin",
    tenantId: "bank-a",
  })
  assert.equal(adminDecision.allowed, true)
})

test("local constraints can reduce but never grant access", () => {
  const restricted = buildSession({
    globalRoles: ["tenant_admin"],
    localDisabledActions: ["workspace.export"],
  })
  const exportDecision = service.decide(restricted, "workspace.export", unboundWorkspace({ ownerId: "owner-x" }))
  assert.equal(exportDecision.allowed, false)
  assert.equal(exportDecision.reason, "local-constraint")

  const editDecision = service.decide(restricted, "workspace.edit", unboundWorkspace({ ownerId: "owner-x" }))
  assert.equal(editDecision.allowed, true)
})

test("workspace.delete requires owner or tenant_admin even for project editors", () => {
  const projectEditorSession = buildSession({
    claims: { userId: "editor-user" },
    projectRoles: { prj_alpha: ["editor"] },
  })
  const decision = service.decide(projectEditorSession, "workspace.delete", projectWorkspace("prj_alpha"))
  assert.equal(decision.allowed, false)

  const projectAdminSession = buildSession({
    claims: { userId: "admin-user" },
    projectRoles: { prj_alpha: ["admin"] },
  })
  const adminDecision = service.decide(projectAdminSession, "workspace.delete", projectWorkspace("prj_alpha"))
  assert.equal(adminDecision.allowed, true)
})

function projectSpecResource(projectContextId: string, ownerId: string | null = "spec-owner"): Resource {
  return {
    kind: "project_spec",
    tenantId: "bank-a",
    projectContextId,
    specId: "spec_1",
    ownerId,
  }
}

test("project_spec owner without project role cannot read, write, or delete", () => {
  const ownerSession = buildSession({
    claims: { userId: "spec-owner" },
    globalRoles: ["owner"],
    projectRoles: {},
  })
  const ownedSpec = projectSpecResource("prj_alpha", "spec-owner")
  for (const action of ["project_spec.read", "project_spec.write", "project_spec.delete"] as Action[]) {
    const decision = service.decide(ownerSession, action, ownedSpec)
    assert.equal(
      decision.allowed,
      false,
      `project_spec owner must not be granted ${action} without an explicit project role`,
    )
    assert.equal(decision.status, 403)
    assert.equal(decision.reason, "insufficient-rights")
  }
})

test("project_spec viewer can read but not write or delete", () => {
  const viewerSession = buildSession({
    claims: { userId: "viewer-user" },
    projectRoles: { prj_alpha: ["viewer"] },
  })
  assert.equal(service.decide(viewerSession, "project_spec.read", projectSpecResource("prj_alpha")).allowed, true)
  const writeDecision = service.decide(viewerSession, "project_spec.write", projectSpecResource("prj_alpha"))
  assert.equal(writeDecision.allowed, false)
  assert.equal(writeDecision.status, 403)
  const deleteDecision = service.decide(viewerSession, "project_spec.delete", projectSpecResource("prj_alpha"))
  assert.equal(deleteDecision.allowed, false)
  assert.equal(deleteDecision.status, 403)
})

test("project_spec editor can read and write but not delete", () => {
  const editorSession = buildSession({
    claims: { userId: "editor-user" },
    projectRoles: { prj_alpha: ["editor"] },
  })
  assert.equal(service.decide(editorSession, "project_spec.read", projectSpecResource("prj_alpha")).allowed, true)
  assert.equal(service.decide(editorSession, "project_spec.write", projectSpecResource("prj_alpha")).allowed, true)
  const deleteDecision = service.decide(editorSession, "project_spec.delete", projectSpecResource("prj_alpha"))
  assert.equal(deleteDecision.allowed, false)
})

test("project_spec admin can read, write, and delete", () => {
  const adminSession = buildSession({
    claims: { userId: "admin-user" },
    projectRoles: { prj_alpha: ["admin"] },
  })
  for (const action of ["project_spec.read", "project_spec.write", "project_spec.delete"] as Action[]) {
    assert.equal(
      service.decide(adminSession, action, projectSpecResource("prj_alpha")).allowed,
      true,
      `project_spec admin should be allowed ${action}`,
    )
  }
})

test("project_spec auditor can read only", () => {
  const auditorSession = buildSession({
    globalRoles: ["auditor"],
  })
  assert.equal(service.decide(auditorSession, "project_spec.read", projectSpecResource("prj_alpha")).allowed, true)
  assert.equal(service.decide(auditorSession, "project_spec.write", projectSpecResource("prj_alpha")).allowed, false)
  assert.equal(service.decide(auditorSession, "project_spec.delete", projectSpecResource("prj_alpha")).allowed, false)
})

test("tenant_admin keeps full project_spec access inside its tenant", () => {
  const adminSession = buildSession({
    globalRoles: ["tenant_admin"],
  })
  for (const action of ["project_spec.read", "project_spec.write", "project_spec.delete"] as Action[]) {
    assert.equal(
      service.decide(adminSession, action, projectSpecResource("prj_alpha")).allowed,
      true,
    )
  }
})

function tenantResource(): Resource {
  return { kind: "tenant", tenantId: "bank-a" }
}

test("TenantResource: workspace.read is allowed for any session in the tenant", () => {
  const roles: EntitlementsGlobalRole[][] = [
    ["viewer"],
    ["editor"],
    ["owner"],
    ["auditor"],
    ["tenant_admin"],
    [],
  ]
  for (const globalRoles of roles) {
    const session = buildSession({ globalRoles })
    const decision = service.decide(session, "workspace.read", tenantResource())
    assert.equal(decision.allowed, true, `workspace.read on tenant must be allowed for roles=${globalRoles.join(",") || "<none>"}`)
  }
})

test("TenantResource: workspace.read is denied cross-tenant with 404", () => {
  const session = buildSession({ globalRoles: ["tenant_admin"] })
  const decision = service.decide(session, "workspace.read", { kind: "tenant", tenantId: "bank-other" })
  assert.equal(decision.allowed, false)
  assert.equal(decision.status, 404)
  assert.equal(decision.reason, "cross-tenant")
})

test("TenantResource: workspace.edit (create) requires editor/owner/tenant_admin and denies viewer/auditor", () => {
  for (const globalRoles of [["editor"], ["owner"], ["tenant_admin"]] as EntitlementsGlobalRole[][]) {
    const session = buildSession({ globalRoles })
    const decision = service.decide(session, "workspace.edit", tenantResource())
    assert.equal(decision.allowed, true, `editor/owner/tenant_admin must be allowed to create. roles=${globalRoles.join(",")}`)
  }
  for (const globalRoles of [["viewer"], ["auditor"], []] as EntitlementsGlobalRole[][]) {
    const session = buildSession({ globalRoles })
    const decision = service.decide(session, "workspace.edit", tenantResource())
    assert.equal(decision.allowed, false, `viewer/auditor/no-role must be denied create. roles=${globalRoles.join(",")}`)
    assert.equal(decision.status, 403)
  }
})

function projectBoundSpec(projectContextId: string, ownerId: string = "spec-owner"): Resource {
  return {
    kind: "spec",
    tenantId: "bank-a",
    ownerId,
    specId: "spec_1",
    workspaceId: "ws_alpha",
    projectContextId,
  }
}

test("Project-bound spec: spec ownerId does not grant access; only project roles do", () => {
  const ownerSession = buildSession({
    claims: { userId: "spec-owner" },
    globalRoles: ["owner"],
    projectRoles: {},
  })
  for (const action of ["spec.read", "spec.write", "spec.delete"] as Action[]) {
    const decision = service.decide(ownerSession, action, projectBoundSpec("prj_alpha", "spec-owner"))
    assert.equal(
      decision.allowed,
      false,
      `Spec ownerId must not grant ${action} on a project-bound spec without a project role`,
    )
    assert.equal(decision.status, 403)
  }
})

test("Project-bound spec: viewer can read but not write or delete", () => {
  const session = buildSession({
    claims: { userId: "viewer-user" },
    projectRoles: { prj_alpha: ["viewer"] },
  })
  assert.equal(service.decide(session, "spec.read", projectBoundSpec("prj_alpha")).allowed, true)
  assert.equal(service.decide(session, "spec.write", projectBoundSpec("prj_alpha")).allowed, false)
  assert.equal(service.decide(session, "spec.delete", projectBoundSpec("prj_alpha")).allowed, false)
})

test("Project-bound spec: editor can read and write but not delete", () => {
  const session = buildSession({
    claims: { userId: "editor-user" },
    projectRoles: { prj_alpha: ["editor"] },
  })
  assert.equal(service.decide(session, "spec.read", projectBoundSpec("prj_alpha")).allowed, true)
  assert.equal(service.decide(session, "spec.write", projectBoundSpec("prj_alpha")).allowed, true)
  assert.equal(service.decide(session, "spec.delete", projectBoundSpec("prj_alpha")).allowed, false)
})

test("Project-bound spec: admin can read, write, and delete", () => {
  const session = buildSession({
    claims: { userId: "admin-user" },
    projectRoles: { prj_alpha: ["admin"] },
  })
  for (const action of ["spec.read", "spec.write", "spec.delete"] as Action[]) {
    assert.equal(service.decide(session, action, projectBoundSpec("prj_alpha")).allowed, true)
  }
})

test("Preview POST policy: workspace.edit is the canonical action — auditor and viewer cannot start/stop preview", () => {
  // Reading workspace.preview is auditor-allowed, but starting/stopping the
  // preview process is a state-changing operation. The migrated /preview route
  // therefore POSTs under workspace.edit. This test pins the AuthorizationService
  // decisions that the route relies on.

  // Auditor: workspace.preview is allowed (read), but workspace.edit is denied.
  const auditorSession = buildSession({ globalRoles: ["auditor"] })
  assert.equal(
    service.decide(auditorSession, "workspace.preview", unboundWorkspace({ ownerId: "x" })).allowed,
    true,
    "auditor must still be able to read preview status",
  )
  const auditorEdit = service.decide(auditorSession, "workspace.edit", unboundWorkspace({ ownerId: "x" }))
  assert.equal(auditorEdit.allowed, false, "auditor must not be able to start/stop preview")
  assert.equal(auditorEdit.status, 403)

  // Project viewer on a project-bound workspace: read-side preview allowed,
  // write-side preview start/stop must be rejected.
  const viewerSession = buildSession({
    claims: { userId: "viewer-user" },
    projectRoles: { prj_alpha: ["viewer"] },
  })
  assert.equal(
    service.decide(viewerSession, "workspace.preview", projectWorkspace("prj_alpha")).allowed,
    true,
  )
  assert.equal(
    service.decide(viewerSession, "workspace.edit", projectWorkspace("prj_alpha")).allowed,
    false,
    "project viewer must not be able to start/stop preview on a project-bound workspace",
  )

  // Project editor: workspace.edit must succeed — including for start/stop POST.
  const editorSession = buildSession({
    claims: { userId: "editor-user" },
    projectRoles: { prj_alpha: ["editor"] },
  })
  assert.equal(
    service.decide(editorSession, "workspace.edit", projectWorkspace("prj_alpha")).allowed,
    true,
  )

  // Project admin: same.
  const adminSession = buildSession({
    claims: { userId: "admin-user" },
    projectRoles: { prj_alpha: ["admin"] },
  })
  assert.equal(
    service.decide(adminSession, "workspace.edit", projectWorkspace("prj_alpha")).allowed,
    true,
  )
})

test("Unbound spec: ownerId still grants access", () => {
  const ownerSession = buildSession({
    claims: { userId: "spec-owner" },
    globalRoles: [],
    projectRoles: {},
  })
  const unboundSpec: Resource = {
    kind: "spec",
    tenantId: "bank-a",
    ownerId: "spec-owner",
    specId: "spec_unbound",
    workspaceId: "ws_personal",
    projectContextId: null,
  }
  assert.equal(service.decide(ownerSession, "spec.read", unboundSpec).allowed, true)
  assert.equal(service.decide(ownerSession, "spec.write", unboundSpec).allowed, true)
})
