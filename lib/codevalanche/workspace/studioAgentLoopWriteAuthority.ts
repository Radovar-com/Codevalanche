import { getAuthorizationService } from "../authorization/index.ts"
import type { SessionContext, WorkspaceResource } from "../session/sessionTypes.ts"
import {
  CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND,
  CODEVALANCHE_STUDIO_AGENT_LOOP_WRITE_AUTHORIZATION_KIND,
  CODEVALANCHE_STUDIO_SERVER_WRITE_AUTHORITY_KIND,
  CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema,
  type CodevalancheStudioAgentLoopPermissionRequiredRequest,
  type CodevalancheStudioAgentLoopPermissionSnapshot,
  type CodevalancheStudioServerWriteAuthority,
  type CodevalancheWorkspaceAgentLoopWriteAuthorization,
} from "./studioAgentLoopPermission.ts"
import {
  CodevalancheStudioApprovalStore,
  getCodevalancheStudioApprovalStore,
  type CodevalancheStudioApprovalScope,
  type CodevalancheStudioWriteApprovalDecision,
} from "./studioAgentLoopApprovalStore.ts"
import type {
  CodevalancheWorkspaceAgentRequestMode,
  CodevalancheWorkspaceManifest,
} from "./workspaceSchemas.ts"

const ratifiedWriteAuthorizations = new WeakSet<object>()
const ratifiedWriteAuthorizationStores = new WeakMap<object, {
  store: CodevalancheStudioApprovalStore
  scope: CodevalancheStudioApprovalScope
}>()

export type CodevalancheStudioAgentLoopWritePermissionDecision =
  | { status: "not_required" }
  | {
      status: "allowed"
      authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
    }
  | {
      status: "blocked"
      statusCode: 403 | 409 | 428
      payload: {
        ok: false
        error: string
        permissionRequired?: {
          id: string
          category: "workspace_file_edits"
          actionLabel: string
          detail: string
          riskLabel?: string | null
        }
      }
    }

class CodevalancheStudioRiskyWriteApprovalRequiredError extends Error {
  readonly status = 428
  readonly permissionRequired: CodevalancheStudioAgentLoopPermissionRequiredRequest

  constructor(message: string, permissionRequired: CodevalancheStudioAgentLoopPermissionRequiredRequest) {
    super(message)
    this.name = "CodevalancheStudioRiskyWriteApprovalRequiredError"
    this.permissionRequired = permissionRequired
  }
}

export function resolveCodevalancheStudioAgentLoopWritePermissionOnServer(input: {
  workspace: CodevalancheWorkspaceManifest
  session: SessionContext
  effectiveMode: CodevalancheWorkspaceAgentRequestMode
  requestHash: string
  intentId: string
  permission?: CodevalancheStudioAgentLoopPermissionSnapshot | null
  permissionStore?: CodevalancheStudioApprovalStore
}): CodevalancheStudioAgentLoopWritePermissionDecision {
  if (input.effectiveMode !== "write") return { status: "not_required" }

  const authorizationDecision = getAuthorizationService().decide(
    input.session,
    "workspace.edit",
    toWorkspaceResource(input.workspace),
  )
  if (!authorizationDecision.allowed) {
    return blockedDecision(
      authorizationDecision.detail || "Your current Codevalanche session cannot edit this workspace.",
    )
  }
  if (!isRequestHash(input.requestHash) || !input.intentId.trim()) {
    return blockedDecision("Studio write authorization requires a server-bound request identity.")
  }
  const permission = input.permission
  if (permission) {
    if (permission.kind !== CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND) {
      return blockedDecision("Invalid Studio permission reference for this write-capable run.")
    }
    if (permission.workspaceId !== input.workspace.id) {
      return blockedDecision("Studio permission reference does not match this workspace.")
    }
  }

  const store = input.permissionStore ?? getCodevalancheStudioApprovalStore()
  const decision = store.resolveWriteAuthorization({
    scope: buildPolicyScope(input.workspace, input.session),
    requestHash: input.requestHash,
    intentId: input.intentId,
    approvalRequestId: permission?.approvalRequestId ?? null,
    authorizationValidUntil: input.session.entitlements.validUntil,
    buildAuthorization: ({ source, reason, permissionRef }) =>
      buildWriteAuthorization({
        workspace: input.workspace,
        session: input.session,
        requestHash: input.requestHash,
        intentId: input.intentId,
        source,
        reason,
        permissionRef,
      }),
  })
  return mapStoreDecision(decision, store, buildPolicyScope(input.workspace, input.session))
}

export function isRatifiedCodevalancheWorkspaceAgentLoopWriteAuthorization(
  value: unknown,
): value is CodevalancheWorkspaceAgentLoopWriteAuthorization {
  if (
    typeof value !== "object" || value === null ||
    !CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema.safeParse(value).success ||
    !ratifiedWriteAuthorizations.has(value)
  ) return false
  const ratification = ratifiedWriteAuthorizationStores.get(value)
  if (!ratification) return false
  try {
    return ratification.store.isIssuedAuthorizationCurrent({
      scope: ratification.scope,
      authorization: value as CodevalancheWorkspaceAgentLoopWriteAuthorization,
    })
  } catch {
    // Store loss/corruption/recovery errors must stop the mutation path.
    return false
  }
}

export async function withCodevalancheStudioWriteAuthorizationCommitLease<T>(input: {
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
  workspaceId: string
  commit: () => Promise<T>
}): Promise<T> {
  const authorization = input.authorization
  if (
    !CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema.safeParse(authorization).success ||
    !ratifiedWriteAuthorizations.has(authorization) ||
    authorization.workspaceId !== input.workspaceId
  ) {
    throw new Error("authority.denied: workspace commit requires server-ratified Studio write permission.")
  }
  const ratification = ratifiedWriteAuthorizationStores.get(authorization)
  if (!ratification || ratification.scope.workspaceId !== input.workspaceId) {
    throw new Error("authority.denied: Studio write permission has no matching policy-store scope.")
  }
  return ratification.store.withIssuedAuthorizationCommitLease({
    scope: ratification.scope,
    authorization,
    commit: input.commit,
  })
}

export function requestCodevalancheStudioRiskyWriteApproval(input: {
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
  workspaceId: string
  riskyPaths: readonly string[]
}): void {
  const authorization = input.authorization
  if (
    authorization.workspaceId !== input.workspaceId ||
    !ratifiedWriteAuthorizations.has(authorization)
  ) {
    throw new Error("authority.denied: risky-write admission requires server-ratified Studio permission.")
  }
  const ratification = ratifiedWriteAuthorizationStores.get(authorization)
  if (!ratification || ratification.scope.workspaceId !== input.workspaceId) {
    throw new Error("authority.denied: risky-write admission has no matching policy-store scope.")
  }
  const decision = ratification.store.requestRiskyWriteApproval({
    scope: ratification.scope,
    authorization,
    riskyPaths: input.riskyPaths,
  })
  if (decision.status === "approval_required" && decision.request) {
    throw new CodevalancheStudioRiskyWriteApprovalRequiredError(decision.reason, decision.request)
  }
  if (decision.status !== "allowed") {
    throw new Error(`authority.denied: ${decision.reason}`)
  }
}

function mapStoreDecision(
  decision: CodevalancheStudioWriteApprovalDecision,
  store: CodevalancheStudioApprovalStore,
  scope: CodevalancheStudioApprovalScope,
): CodevalancheStudioAgentLoopWritePermissionDecision {
  if (decision.status === "allowed") {
    return {
      status: "allowed",
      authorization: ratifyWriteAuthorization(decision.authorization, store, scope),
    }
  }
  if (decision.status === "approval_required") {
    return {
      status: "blocked",
      statusCode: 428,
      payload: {
        ok: false,
        error: decision.reason,
        permissionRequired: decision.request,
      },
    }
  }
  if (decision.status === "conflict") {
    return {
      status: "blocked",
      statusCode: 409,
      payload: { ok: false, error: decision.reason },
    }
  }
  return blockedDecision(decision.reason)
}

function buildWriteAuthorization(input: {
  workspace: CodevalancheWorkspaceManifest
  session: SessionContext
  requestHash: string
  intentId?: string
  source: CodevalancheWorkspaceAgentLoopWriteAuthorization["source"]
  permissionRef: string
  reason: string
}): CodevalancheWorkspaceAgentLoopWriteAuthorization {
  return {
    kind: CODEVALANCHE_STUDIO_AGENT_LOOP_WRITE_AUTHORIZATION_KIND,
    workspaceId: input.workspace.id,
    category: "workspace_file_edits",
    source: input.source,
    permissionRef: input.permissionRef,
    requestHash: input.requestHash,
    ...(input.intentId ? { intentId: input.intentId } : {}),
    requiresHumanReview: input.source === "user_approved_once",
    reason: input.reason,
    serverAuthority: buildServerAuthority(input),
  }
}

function ratifyWriteAuthorization(
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization,
  store: CodevalancheStudioApprovalStore,
  scope: CodevalancheStudioApprovalScope,
): CodevalancheWorkspaceAgentLoopWriteAuthorization {
  Object.freeze(authorization.serverAuthority.globalRoles)
  Object.freeze(authorization.serverAuthority.projectRoles)
  Object.freeze(authorization.serverAuthority)
  Object.freeze(authorization)
  ratifiedWriteAuthorizations.add(authorization)
  ratifiedWriteAuthorizationStores.set(authorization, { store, scope })
  return authorization
}

function buildServerAuthority(input: {
  workspace: CodevalancheWorkspaceManifest
  session: SessionContext
}): CodevalancheStudioServerWriteAuthority {
  return {
    kind: CODEVALANCHE_STUDIO_SERVER_WRITE_AUTHORITY_KIND,
    action: "workspace.edit",
    tenantId: input.session.claims.tenantId,
    userId: input.session.claims.userId,
    actorKind: input.session.claims.source === "local-dev" ? "local_user" : "remote_user",
    requestId: input.session.request.requestId,
    globalRoles: [...input.session.entitlements.globalRoles],
    projectRoles: input.workspace.projectContextId
      ? [...(input.session.entitlements.projectRoles[input.workspace.projectContextId] || [])]
      : [],
    validUntil: input.session.entitlements.validUntil,
  }
}

function buildPolicyScope(
  workspace: CodevalancheWorkspaceManifest,
  session: SessionContext,
): CodevalancheStudioApprovalScope {
  return {
    tenantId: session.claims.tenantId,
    userId: session.claims.userId,
    workspaceId: workspace.id,
  }
}

function toWorkspaceResource(workspace: CodevalancheWorkspaceManifest): WorkspaceResource {
  return {
    kind: "workspace",
    tenantId: workspace.tenantId,
    ownerId: workspace.ownerId,
    workspaceId: workspace.id,
    projectContextId: workspace.projectContextId,
  }
}

function blockedDecision(error: string): CodevalancheStudioAgentLoopWritePermissionDecision {
  return {
    status: "blocked",
    statusCode: 403,
    payload: { ok: false, error },
  }
}

function isRequestHash(value: string) {
  return /^[a-f0-9]{64}$/.test(value)
}
