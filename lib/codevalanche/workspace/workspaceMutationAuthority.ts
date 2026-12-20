import {
  isRatifiedServiceAccountAuthorityGrant,
  type CodevalancheAuthorityGrant,
} from "../../agent/codevalancheAuthorityGrant.ts"
import { getAuthorizationService } from "../authorization/index.ts"
import { getActiveSessionContext } from "../session/SessionContext.ts"
import type {
  CodevalancheWorkspaceActivityActor,
  CodevalancheWorkspaceActivitySource,
  CodevalancheWorkspaceManifest,
} from "./workspaceSchemas.ts"
import { assertCodevalancheStudioMutationGrantIsCurrent } from "./studioAgentLoopMutationAuthority.ts"

type MutationAuthorityWorkspace = Pick<CodevalancheWorkspaceManifest, "id"> & Partial<Pick<
  CodevalancheWorkspaceManifest,
  "rootDir" | "tenantId" | "ownerId" | "projectContextId"
>>

export function assertProtectedWorkspaceMutationHasAuthorityGrant(input: {
  source: CodevalancheWorkspaceActivitySource
  actor: CodevalancheWorkspaceActivityActor
  workspace: MutationAuthorityWorkspace
  authorityGrant?: CodevalancheAuthorityGrant | null
  turnId?: string | null
}) {
  if (input.source === "agent_tool" && input.actor !== "assistant") {
    throw new Error("authority.denied: agent_tool workspace mutations must use the assistant actor.")
  }
  const isAgentToolMutation = input.source === "agent_tool" && input.actor === "assistant"
  if (!isAgentToolMutation) return
  const grant = input.authorityGrant
  if (!grant) {
    throw new Error("authority.denied: agent-sourced workspace mutation requires a replayable AuthorityGrant at the mutation boundary.")
  }
  if (grant.capability.scope !== "fs.write") {
    throw new Error(`authority.denied: agent-sourced workspace mutation requires fs.write authority, got ${grant.capability.scope}.`)
  }
  if (grant.workspace.id !== input.workspace.id) {
    throw new Error("authority.denied: workspace mutation grant does not match the target workspace.")
  }
  if (input.workspace.rootDir && grant.workspace.rootRef !== `local:${input.workspace.rootDir}`) {
    throw new Error("authority.denied: workspace mutation grant root does not match the target workspace.")
  }
  const basis = grant.entitlementBasis
  if (basis.kind === "none-checked") {
    throw new Error("authority.denied: agent-sourced workspace mutation cannot use unchecked authority.")
  }
  if (basis.kind === "service-account-policy") {
    if (isRatifiedServiceAccountAuthorityGrant(grant)) {
      assertCodevalancheStudioMutationGrantIsCurrent({
        authorityGrant: grant,
        workspaceId: input.workspace.id,
        turnId: input.turnId,
      })
      return
    }
    throw new Error("authority.denied: service-account-policy authority must match a ratified service-account registry entry (unratified serviceAccountId/policyId/scope).")
  }

  const session = getActiveSessionContext()
  if (!session) {
    throw new Error("authority.denied: role-backed workspace mutation requires an active server session.")
  }
  if (
    grant.actor.id !== session.claims.userId ||
    (grant.actor.kind !== "local_user" && grant.actor.kind !== "remote_user")
  ) {
    throw new Error("authority.denied: role-backed workspace mutation actor does not match the active server session.")
  }
  if (
    session.entitlements.tenantId !== session.claims.tenantId ||
    session.entitlements.userId !== session.claims.userId
  ) {
    throw new Error("authority.denied: active identity and entitlement subjects do not match.")
  }
  if (input.workspace.tenantId && input.workspace.tenantId !== session.claims.tenantId) {
    throw new Error("authority.denied: role-backed workspace mutation tenant does not match the active server session.")
  }
  if (!sameStringSet(basis.globalRoles, session.entitlements.globalRoles)) {
    throw new Error("authority.denied: role-backed workspace mutation global roles are stale or fabricated.")
  }
  const currentProjectRoles = input.workspace.projectContextId
    ? session.entitlements.projectRoles[input.workspace.projectContextId] || []
    : []
  if (input.workspace.projectContextId !== undefined && !sameStringSet(basis.projectRoles, currentProjectRoles)) {
    throw new Error("authority.denied: role-backed workspace mutation project roles are stale or fabricated.")
  }
  const claimsExpireAtMs = Date.parse(session.claims.expiresAt)
  const entitlementsExpireAtMs = Date.parse(session.entitlements.validUntil)
  if (
    basis.validUntil !== session.entitlements.validUntil ||
    grant.expiry.kind !== "session-entitlement" ||
    grant.expiry.validUntil !== session.entitlements.validUntil ||
    !Number.isFinite(claimsExpireAtMs) ||
    !Number.isFinite(entitlementsExpireAtMs) ||
    claimsExpireAtMs <= Date.now() ||
    entitlementsExpireAtMs <= Date.now()
  ) {
    throw new Error("authority.denied: role-backed workspace mutation entitlement has expired or changed.")
  }

  if (hasCompleteWorkspaceResource(input.workspace)) {
    const decision = getAuthorizationService().decide(session, "workspace.edit", {
      kind: "workspace",
      tenantId: input.workspace.tenantId,
      ownerId: input.workspace.ownerId,
      workspaceId: input.workspace.id,
      projectContextId: input.workspace.projectContextId,
    })
    if (!decision.allowed) {
      throw new Error(`authority.denied: active server session cannot edit this workspace (${decision.reason}).`)
    }
  }
  assertCodevalancheStudioMutationGrantIsCurrent({
    authorityGrant: grant,
    workspaceId: input.workspace.id,
    turnId: input.turnId,
  })
}

function hasCompleteWorkspaceResource(
  workspace: MutationAuthorityWorkspace,
): workspace is Pick<CodevalancheWorkspaceManifest, "id" | "tenantId" | "ownerId" | "projectContextId"> {
  return typeof workspace.tenantId === "string" &&
    typeof workspace.ownerId === "string" &&
    Object.prototype.hasOwnProperty.call(workspace, "projectContextId")
}

function sameStringSet(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false
  if (new Set(left).size !== left.length || new Set(right).size !== right.length) return false
  const rightSet = new Set(right)
  return left.every((value) => rightSet.has(value))
}
