import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { mkdtempSync } from "node:fs"

import { buildEmptyEntitlementsConstraints, type SessionContext } from "../../lib/codevalanche/session/sessionTypes.ts"
import { CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND } from "../../lib/codevalanche/workspace/studioAgentLoopPermission.ts"
import { deriveCodevalancheStudioMutationAuthorityGrant } from "../../lib/codevalanche/workspace/studioAgentLoopMutationAuthority.ts"
import { resolveCodevalancheStudioAgentLoopWritePermissionOnServer } from "../../lib/codevalanche/workspace/studioAgentLoopWriteAuthority.ts"
import { CodevalancheStudioApprovalStore } from "../../lib/codevalanche/workspace/studioAgentLoopApprovalStore.ts"
import type { CodevalancheWorkspaceManifest } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"

/** The approval store only needs a stable 64-hex digest that the challenge and the retry share. */
function buildCodevalancheTestPermissionRequestHash(input: { workspaceId: string; request: unknown }): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex")
}

const codevalancheTestPermissionStore = new CodevalancheStudioApprovalStore({
  rootDir: mkdtempSync(path.join(os.tmpdir(), "codevalanche-test-approval-store-")),
})

export function createCodevalancheTestWorkspaceWriteAuthority(input: {
  workspace: CodevalancheWorkspaceManifest
  runId: string
  session?: SessionContext
}) {
  const issued = createCodevalancheTestWorkspaceWriteAuthorization(input)
  return {
    ...issued,
    get grant() {
      return deriveCodevalancheStudioMutationAuthorityGrant({
        workspace: input.workspace,
        runId: input.runId,
        toolName: "apply_operations",
        requiresHumanReview: false,
        writeAuthorization: issued.authorization,
      })
    },
  }
}

export function createCodevalancheTestWorkspaceWriteAuthorization(input: {
  workspace: CodevalancheWorkspaceManifest
  runId: string
  session?: SessionContext
}) {
  const session = input.session || createCodevalancheTestSessionForWorkspace(input.workspace, input.runId)
  const intentId = `test-authority:${input.runId}`
  const requestHash = buildCodevalancheTestPermissionRequestHash({
    workspaceId: input.workspace.id,
    request: { intentId, mode: "write", runId: input.runId },
  })
  const firstDecision = resolveCodevalancheStudioAgentLoopWritePermissionOnServer({
    workspace: input.workspace,
    session,
    effectiveMode: "write",
    requestHash,
    intentId,
    permissionStore: codevalancheTestPermissionStore,
    permission: {
      kind: CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND,
      workspaceId: input.workspace.id,
    },
  })
  assert.equal(firstDecision.status, "blocked")
  if (firstDecision.status !== "blocked" || !firstDecision.payload.permissionRequired?.id) {
    throw new Error("Expected Codevalanche test workspace write approval challenge.")
  }
  codevalancheTestPermissionStore.decideApproval({
    scope: {
      tenantId: session.claims.tenantId,
      userId: session.claims.userId,
      workspaceId: input.workspace.id,
    },
    approvalRequestId: firstDecision.payload.permissionRequired.id,
    decision: "allow_once",
  })
  const permissionDecision = resolveCodevalancheStudioAgentLoopWritePermissionOnServer({
    workspace: input.workspace,
    session,
    effectiveMode: "write",
    requestHash,
    intentId,
    permissionStore: codevalancheTestPermissionStore,
    permission: {
      kind: CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND,
      workspaceId: input.workspace.id,
      approvalRequestId: firstDecision.payload.permissionRequired.id,
    },
  })
  assert.equal(permissionDecision.status, "allowed")
  if (permissionDecision.status !== "allowed") {
    throw new Error("Expected Codevalanche test workspace write authorization.")
  }
  return { session, authorization: permissionDecision.authorization }
}

export function createCodevalancheTestSessionForWorkspace(
  workspace: CodevalancheWorkspaceManifest,
  requestId = "workspace-authority",
): SessionContext {
  const now = new Date()
  const validUntil = new Date(now.getTime() + 60_000).toISOString()
  return {
    claims: {
      tenantId: workspace.tenantId,
      userId: workspace.ownerId,
      email: "workspace-authority@example.test",
      displayName: "Workspace authority test",
      groups: [],
      provider: "local-dev",
      expiresAt: validUntil,
      source: "local-dev",
      sourceVersion: null,
    },
    entitlements: {
      tenantId: workspace.tenantId,
      userId: workspace.ownerId,
      globalRoles: ["owner"],
      projectRoles: workspace.projectContextId
        ? { [workspace.projectContextId]: ["editor"] }
        : {},
      apps: ["codevalanche"],
      constraints: buildEmptyEntitlementsConstraints(),
      fetchedAt: now.toISOString(),
      validUntil,
      source: "local-dev",
      sourceVersion: null,
    },
    request: {
      requestId: `req-${requestId}`,
      requestPath: "/tests/workspace-write-authority",
    },
  }
}
