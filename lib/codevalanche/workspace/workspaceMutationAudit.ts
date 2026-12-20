import { emitAuditEvent } from "../../observability/auditEvents.ts"
import { getActiveSessionContext } from "../session/SessionContext.ts"
import {
  getActiveCodevalancheWorkspaceTenantContext,
  getLocalCodevalancheWorkspaceTenantContext,
} from "./workspaceTenantContext.ts"
import { isLocalDevFallbackAllowed } from "../identity/adapterName.ts"
import type { CodevalancheWorkspaceAssistantFileChange } from "./workspaceSchemas.ts"
import {
  buildMutationPolicyAuditMetadata,
  type CodevalancheWorkspaceMutationPolicy,
} from "./workspaceMutationPolicy.ts"

export function emitFileMutationAuditEvents(input: {
  workspaceId: string
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  policy: CodevalancheWorkspaceMutationPolicy
}): void {
  const session = getActiveSessionContext()
  if (!session) {
    const auditContext = resolveNonSessionMutationAuditContext(input.policy)
    for (const change of input.fileChanges) {
      if (change.changeType === "noop") {
        continue
      }
      emitAuditEvent({
        name: change.changeType === "deleted" ? "workspace.file_delete" : "workspace.file_write",
        actor: auditContext.actor,
        target: { type: "workspace_file", id: `${input.workspaceId}:${change.path}` },
        timestamp: new Date().toISOString(),
        requestId: auditContext.requestId,
        outcome: "success",
        metadata: {
          workspaceId: input.workspaceId,
          path: change.path,
          changeType: change.changeType,
          ...buildMutationPolicyAuditMetadata(input.policy),
        },
      })
    }
    return
  }
  for (const change of input.fileChanges) {
    if (change.changeType === "noop") {
      continue
    }
    emitAuditEvent({
      name: change.changeType === "deleted" ? "workspace.file_delete" : "workspace.file_write",
      actor: {
        tenantId: session.claims.tenantId,
        userId: session.claims.userId,
        roles: session.entitlements.globalRoles,
      },
      target: { type: "workspace_file", id: `${input.workspaceId}:${change.path}` },
      timestamp: new Date().toISOString(),
      requestId: session.request.requestId,
      outcome: "success",
      metadata: {
        workspaceId: input.workspaceId,
        path: change.path,
        changeType: change.changeType,
        ...buildMutationPolicyAuditMetadata(input.policy),
      },
    })
  }
}

export function assertFileMutationAuditContext(policy: CodevalancheWorkspaceMutationPolicy): void {
  if (getActiveSessionContext()) {
    return
  }
  resolveNonSessionMutationAuditContext(policy)
}

function resolveNonSessionMutationAuditContext(policy: CodevalancheWorkspaceMutationPolicy) {
  if (policy.kind === "system") {
    return {
      actor: {
        type: "system" as const,
        sourceLabel: policy.sourceLabel,
        justification: policy.justification,
        tenantId: null,
        userId: null,
        roles: [] as [],
      },
      requestId: null,
    }
  }

  const tenantContext = getActiveCodevalancheWorkspaceTenantContext()
    || (isLocalDevFallbackAllowed() ? getLocalCodevalancheWorkspaceTenantContext() : null)
  if (!tenantContext) {
    throw new Error(
      "Non-system mutations require an active session. Caller must wrap in withSession or use systemMutationPolicy with explicit justification.",
    )
  }
  return {
    actor: {
      tenantId: tenantContext.tenantId,
      userId: tenantContext.userId,
      roles: tenantContext.roles,
    },
    requestId: tenantContext.requestId || null,
  }
}
