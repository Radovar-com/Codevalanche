import type {
  Action,
  Decision,
  Entitlements,
  EntitlementsProjectRole,
  Resource,
  SessionContext,
} from "../session/sessionTypes.ts"

type WritingAction =
  | "workspace.edit"
  | "workspace.delete"
  | "workspace.export"
  | "spec.write"
  | "spec.delete"
  | "spec.restrict"
  | "project_spec.write"
  | "project_spec.delete"
  | "agent.run"
  | "tool.invoke"
  | "admin.config_write"

const WRITING_ACTIONS: ReadonlySet<WritingAction> = new Set<WritingAction>([
  "workspace.edit",
  "workspace.delete",
  "workspace.export",
  "spec.write",
  "spec.delete",
  "spec.restrict",
  "project_spec.write",
  "project_spec.delete",
  "agent.run",
  "tool.invoke",
  "admin.config_write",
])

const READ_AUDIT_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  "workspace.read",
  "workspace.preview",
  "spec.read",
  "project_spec.read",
])

const ADMIN_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  "admin.config_read",
  "admin.config_write",
])

/*
 * Per-install desktop configuration surfaces (Settings, Local Models, usage,
 * diagnostics, provider auth status). Deliberately NOT admin actions: they
 * describe the user's own machine, so they must keep working in offline
 * account sessions where tenant administration is fail-closed. Reads are open
 * to any authenticated in-tenant session; writes require a role that may
 * change machine state (auditor and viewer stay read-only).
 */
const DESKTOP_SETTINGS_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  "desktop.settings_read",
  "desktop.settings_write",
])

export class AuthorizationService {
  decide(session: SessionContext, action: Action, resource: Resource): Decision {
    const tenantScopeDecision = this.assertTenantScope(session.entitlements, resource)
    if (tenantScopeDecision) {
      return tenantScopeDecision
    }

    if (session.entitlements.constraints.localDisabledActions.includes(action)) {
      return deny(403, "local-constraint", `Action ${action} is disabled by local Codevalanche constraints.`)
    }

    const enterpriseDecision = this.evaluateEnterpriseGrant(session, action, resource)
    if (!enterpriseDecision.allowed) {
      return enterpriseDecision
    }

    return allow()
  }

  private assertTenantScope(entitlements: Entitlements, resource: Resource): Decision | null {
    if (entitlements.tenantId !== resource.tenantId) {
      return deny(404, "cross-tenant", "Resource tenant does not match session entitlements tenant.")
    }
    return null
  }

  private evaluateEnterpriseGrant(
    session: SessionContext,
    action: Action,
    resource: Resource,
  ): Decision {
    const globalRoles = new Set(session.entitlements.globalRoles)
    const isTenantAdmin = globalRoles.has("tenant_admin")
    const isAuditor = globalRoles.has("auditor")

    if (action === "audit.read") {
      if (resource.kind !== "audit") {
        return deny(403, "insufficient-rights", "audit.read requires an audit resource.")
      }
      if (isAuditor || isTenantAdmin) {
        return allow()
      }
      return deny(403, "insufficient-rights", "audit.read requires auditor or tenant_admin role.")
    }

    if (DESKTOP_SETTINGS_ACTIONS.has(action)) {
      if (resource.kind !== "admin") {
        return deny(403, "insufficient-rights", `${action} requires an admin resource.`)
      }
      if (action === "desktop.settings_read") {
        return allow()
      }
      if (isAuditor) {
        return deny(403, "insufficient-rights", "Auditor role may not change desktop settings.")
      }
      // The machine belongs to its owner: enterprise content editors keep the
      // 403 they always had on machine-state changes (pinned by the CLI
      // maintenance enterprise RBAC test); reads above stay open to them.
      if (isTenantAdmin || globalRoles.has("owner")) {
        return allow()
      }
      return deny(403, "insufficient-rights", "desktop.settings_write requires owner or tenant_admin role.")
    }

    if (ADMIN_ACTIONS.has(action)) {
      if (resource.kind !== "admin") {
        return deny(403, "insufficient-rights", `${action} requires an admin resource.`)
      }
      if (isTenantAdmin) {
        return allow()
      }
      return deny(403, "insufficient-rights", `${action} requires tenant_admin role.`)
    }

    if (isAuditor && (WRITING_ACTIONS as ReadonlySet<Action>).has(action)) {
      return deny(403, "insufficient-rights", "Auditor role may not write, export, or invoke tools.")
    }

    if (resource.kind === "workspace") {
      return this.evaluateWorkspaceAccess({
        session,
        action,
        resource,
        globalRoles,
        isTenantAdmin,
        isAuditor,
      })
    }

    if (resource.kind === "spec") {
      return this.evaluateSpecAccess({
        session,
        action,
        resource,
        globalRoles,
        isTenantAdmin,
        isAuditor,
      })
    }

    if (resource.kind === "project_spec" || resource.kind === "project") {
      return this.evaluateProjectAccess({
        session,
        action,
        resource,
        isTenantAdmin,
        isAuditor,
      })
    }

    if (resource.kind === "tenant") {
      return this.evaluateTenantAccess({
        action,
        globalRoles,
        isTenantAdmin,
        isAuditor,
      })
    }

    return deny(403, "insufficient-rights", `Unsupported resource kind for action ${action}.`)
  }

  private evaluateTenantAccess(input: {
    action: Action
    globalRoles: Set<string>
    isTenantAdmin: boolean
    isAuditor: boolean
  }): Decision {
    const { action, globalRoles, isTenantAdmin, isAuditor } = input

    if (isTenantAdmin) {
      return allow()
    }

    // Read-shaped actions at tenant scope are open to any authenticated session
    // in the tenant. Cross-tenant requests are already blocked by tenant scope
    // (404 cross-tenant) earlier in this same decide() pass.
    if (
      action === "workspace.read"
      || action === "workspace.preview"
      || action === "spec.read"
      || action === "project_spec.read"
    ) {
      return allow()
    }

    if (isAuditor) {
      return deny(403, "insufficient-rights", "Auditor role may not perform write actions at tenant scope.")
    }

    // Creating a workspace inside the tenant maps to workspace.edit on tenant.
    // Permitted for tenant_admin (handled above), editor, or any session with
    // the legacy `owner` global role (local-dev / hmac-proxy compatibility).
    if (action === "workspace.edit") {
      if (globalRoles.has("editor") || globalRoles.has("owner")) {
        return allow()
      }
      return deny(403, "insufficient-rights", "Tenant scope workspace.edit (create) requires editor/owner/tenant_admin.")
    }

    // Tenant-scoped agent / tool execution (chat, intent, orchestrate,
    // tenant-wide model invocation). Auditor / viewer / no-role must never be
    // able to drive any code execution; tenant_admin already passed above.
    if (action === "agent.run" || action === "tool.invoke") {
      if (globalRoles.has("editor") || globalRoles.has("owner")) {
        return allow()
      }
      return deny(
        403,
        "insufficient-rights",
        `Tenant scope ${action} requires editor/owner/tenant_admin.`,
      )
    }

    return deny(403, "insufficient-rights", `Unsupported action ${action} on tenant resource.`)
  }

  private evaluateWorkspaceAccess(input: {
    session: SessionContext
    action: Action
    resource: Extract<Resource, { kind: "workspace" }>
    globalRoles: Set<string>
    isTenantAdmin: boolean
    isAuditor: boolean
  }): Decision {
    const { session, action, resource, globalRoles, isTenantAdmin, isAuditor } = input

    if (isTenantAdmin) {
      return allow()
    }

    if (isAuditor) {
      if (READ_AUDIT_ACTIONS.has(action)) {
        return allow()
      }
      return deny(403, "insufficient-rights", "Auditor role allows read access only.")
    }

    if (resource.projectContextId) {
      const projectRoles = new Set(
        session.entitlements.projectRoles[resource.projectContextId] || [],
      )
      return decideProjectBoundWorkspace({ action, projectRoles })
    }

    const isOwner = resource.ownerId === session.claims.userId
    if (isOwner) {
      return allow()
    }

    if (globalRoles.has("viewer") && (action === "workspace.read" || action === "workspace.preview")) {
      return allow()
    }

    return deny(403, "insufficient-rights", `User lacks rights for ${action} on workspace.`)
  }

  private evaluateSpecAccess(input: {
    session: SessionContext
    action: Action
    resource: Extract<Resource, { kind: "spec" }>
    globalRoles: Set<string>
    isTenantAdmin: boolean
    isAuditor: boolean
  }): Decision {
    const { session, action, resource, globalRoles, isTenantAdmin, isAuditor } = input

    if (isTenantAdmin) {
      return allow()
    }
    if (isAuditor) {
      if (action === "spec.read") {
        return allow()
      }
      return deny(403, "insufficient-rights", "Auditor role allows spec.read only.")
    }

    // When the parent workspace is project-bound, the spec inherits the
    // project authorization model: ownerId does not grant access.
    if (resource.projectContextId) {
      const projectRoles = new Set(
        session.entitlements.projectRoles[resource.projectContextId] || [],
      )
      return decideProjectBoundSpec({ action, projectRoles })
    }

    const isOwner = resource.ownerId === session.claims.userId
    if (isOwner) {
      return allow()
    }

    if (globalRoles.has("editor")) {
      if (action === "spec.read" || action === "spec.write") {
        return allow()
      }
      return deny(403, "insufficient-rights", "Editor cannot delete or restrict specs.")
    }
    if (globalRoles.has("viewer") && action === "spec.read") {
      return allow()
    }
    if (globalRoles.has("owner") && action === "spec.read") {
      return allow()
    }
    return deny(403, "insufficient-rights", `User lacks rights for ${action} on spec.`)
  }

  private evaluateProjectAccess(input: {
    session: SessionContext
    action: Action
    resource: Extract<Resource, { kind: "project_spec" | "project" }>
    isTenantAdmin: boolean
    isAuditor: boolean
  }): Decision {
    const { session, action, resource, isTenantAdmin, isAuditor } = input

    if (isTenantAdmin) {
      return allow()
    }
    if (isAuditor) {
      if (action === "project_spec.read") {
        return allow()
      }
      return deny(403, "insufficient-rights", "Auditor role allows project_spec.read only.")
    }

    const projectContextId = resource.projectContextId
    const projectRoles = new Set(
      session.entitlements.projectRoles[projectContextId] || [],
    )
    const hasAdmin = projectRoles.has("admin")
    const hasEditor = projectRoles.has("editor")
    const hasViewer = projectRoles.has("viewer")

    if (action === "project_spec.read") {
      if (hasAdmin || hasEditor || hasViewer) {
        return allow()
      }
      return deny(403, "insufficient-rights", "Project role required to read project_spec.")
    }

    if (action === "project_spec.write") {
      if (hasAdmin || hasEditor) {
        return allow()
      }
      return deny(
        403,
        "insufficient-rights",
        "Project role 'admin' or 'editor' required to write project_spec. project_spec.ownerId does not grant write access.",
      )
    }

    if (action === "project_spec.delete") {
      if (hasAdmin) {
        return allow()
      }
      return deny(
        403,
        "insufficient-rights",
        "Project role 'admin' required to delete project_spec. project_spec.ownerId does not grant delete access.",
      )
    }

    return deny(403, "insufficient-rights", `Unsupported action ${action} on project resource.`)
  }
}

function decideProjectBoundSpec(input: {
  action: Action
  projectRoles: Set<EntitlementsProjectRole>
}): Decision {
  const { action, projectRoles } = input

  const hasAdmin = projectRoles.has("admin")
  const hasEditor = projectRoles.has("editor")
  const hasViewer = projectRoles.has("viewer")

  if (action === "spec.read") {
    if (hasAdmin || hasEditor || hasViewer) {
      return allow()
    }
    return deny(403, "insufficient-rights", "Project role required to read a spec in a project-bound workspace.")
  }

  if (action === "spec.write") {
    if (hasAdmin || hasEditor) {
      return allow()
    }
    return deny(
      403,
      "insufficient-rights",
      "Project role 'admin' or 'editor' required to write a spec in a project-bound workspace. Spec ownerId does not grant access on project-bound workspaces.",
    )
  }

  if (action === "spec.delete" || action === "spec.restrict") {
    if (hasAdmin) {
      return allow()
    }
    return deny(
      403,
      "insufficient-rights",
      `Project role 'admin' required to ${action} a spec in a project-bound workspace.`,
    )
  }

  return deny(403, "insufficient-rights", `Unsupported action ${action} on a spec in a project-bound workspace.`)
}

function decideProjectBoundWorkspace(input: {
  action: Action
  projectRoles: Set<EntitlementsProjectRole>
}): Decision {
  const { action, projectRoles } = input

  const hasAdmin = projectRoles.has("admin")
  const hasEditor = projectRoles.has("editor")
  const hasViewer = projectRoles.has("viewer")

  if (action === "workspace.read" || action === "workspace.preview") {
    if (hasAdmin || hasEditor || hasViewer) {
      return allow()
    }
    return deny(403, "insufficient-rights", `Project role required to ${action} a project-bound workspace.`)
  }

  if (
    action === "workspace.edit"
    || action === "workspace.export"
    || action === "agent.run"
    || action === "tool.invoke"
  ) {
    if (hasAdmin || hasEditor) {
      return allow()
    }
    return deny(
      403,
      "insufficient-rights",
      `Project role 'admin' or 'editor' required to ${action} a project-bound workspace. Workspace owner does not grant access on project-bound workspaces.`,
    )
  }

  if (action === "workspace.delete") {
    if (hasAdmin) {
      return allow()
    }
    return deny(
      403,
      "insufficient-rights",
      "Project role 'admin' required to delete a project-bound workspace. Workspace owner does not grant deletion on project-bound workspaces.",
    )
  }

  return deny(403, "insufficient-rights", `Unsupported action ${action} on project-bound workspace.`)
}

function allow(): Decision {
  return {
    allowed: true,
    status: 200,
    reason: "allowed",
  }
}

function deny(status: Decision["status"], reason: Decision["reason"], detail: string): Decision {
  return {
    allowed: false,
    status,
    reason,
    detail,
  }
}
