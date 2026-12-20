import type { CodevalancheWorkspaceAgentLoopWriteAuthorization } from "./studioAgentLoopPermission.ts"
import {
  approvalRequired,
  ensurePendingApprovalRequest,
  fingerprintCodevalancheStudioWriteAuthorization,
  isIssuedAuthorizationCurrentInDocument,
} from "./studioAgentLoopPermissionAuthorization.ts"
import {
  expireApprovalDocumentRecords,
  isFutureIso,
  minIso,
  touchApprovalDocument,
  trimApprovalDocument,
} from "./studioAgentLoopApprovalStoreDocument.ts"
import {
  CodevalancheStudioApprovalStoreError,
  type ApprovalDocument,
  type IssuedApprovalRecord,
  type WriteApprovalDecision,
} from "./studioAgentLoopApprovalStoreTypes.ts"

export function resolveWriteAuthorizationInDocument(input: {
  document: ApprovalDocument
  now: string
  requestHash: string
  intentId: string
  approvalRequestId?: string | null
  authorizationValidUntil: string
  idGenerator: () => string
  buildAuthorization: (input: {
    source: "user_approved_once"
    reason: string
    permissionRef: string
  }) => CodevalancheWorkspaceAgentLoopWriteAuthorization
}): WriteApprovalDecision {
  expireApprovalDocumentRecords(input.document, input.now)
  const approval = input.approvalRequestId
    ? input.document.approvalRequests.find((candidate) =>
        candidate.id === input.approvalRequestId &&
        candidate.category === "workspace_file_edits" &&
        candidate.intentId === input.intentId &&
        candidate.requestHash === input.requestHash &&
        candidate.state === "approved_once"
      ) ?? null
    : null
  if (!approval) {
    const pending = ensurePendingApprovalRequest({
      document: input.document,
      now: input.now,
      intentId: input.intentId,
      requestHash: input.requestHash,
      idGenerator: input.idGenerator,
    })
    touchApprovalDocument(input.document, input.now)
    return approvalRequired("Workspace changes require a one-time approval for this exact request.", pending.id)
  }

  const expiresAt = minIso(input.authorizationValidUntil, approval.expiresAt)
  if (!isFutureIso(expiresAt, input.now)) {
    const pending = ensurePendingApprovalRequest({
      document: input.document,
      now: input.now,
      intentId: input.intentId,
      requestHash: input.requestHash,
      idGenerator: input.idGenerator,
    })
    touchApprovalDocument(input.document, input.now)
    return approvalRequired("The previous one-time approval expired.", pending.id)
  }

  const permissionRef = `studio-write:${input.idGenerator()}`
  const authorization = input.buildAuthorization({
    source: "user_approved_once",
    reason: "Allowed by a server-recorded one-time approval for this exact request.",
    permissionRef,
  })
  if (authorization.requestHash !== input.requestHash) {
    throw new Error("studio_approval_authorization_request_hash_mismatch")
  }
  approval.state = "consumed"
  approval.consumedAt = input.now
  const issued: IssuedApprovalRecord = {
    permissionRef,
    category: "workspace_file_edits",
    source: "user_approved_once",
    requestHash: input.requestHash,
    approvalRequestId: approval.id,
    fingerprints: [fingerprintCodevalancheStudioWriteAuthorization(authorization)],
    createdAt: input.now,
    expiresAt,
    pausedRunId: null,
    revokedAt: null,
    activeResumeAttemptId: null,
    resumeLeaseExpiresAt: null,
    resumeStartedAt: null,
    completedPausedRunId: null,
  }
  input.document.issuedAuthorizations.push(issued)
  trimApprovalDocument(input.document)
  if (!input.document.issuedAuthorizations.includes(issued)) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_authorization_capacity_exceeded", 429)
  }
  touchApprovalDocument(input.document, input.now)
  return { status: "allowed", authorization }
}

export function admitRiskyWriteWithExactApproval(input: {
  document: ApprovalDocument
  now: string
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
}): WriteApprovalDecision {
  expireApprovalDocumentRecords(input.document, input.now)
  return isIssuedAuthorizationCurrentInDocument(input.document, input.authorization, input.now)
    ? { status: "allowed", authorization: input.authorization }
    : { status: "blocked", reason: "The one-time workspace approval is no longer current." }
}
