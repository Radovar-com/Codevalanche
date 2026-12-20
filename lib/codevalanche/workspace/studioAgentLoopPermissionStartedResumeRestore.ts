import type {
  CodevalancheWorkspaceAgentLoopWriteAuthorization,
} from "./studioAgentLoopPermission.ts"
import {
  appendAuthorizationFingerprint,
  fingerprintCodevalancheStudioWriteAuthorization,
  resolveCurrentResumeApproval,
} from "./studioAgentLoopPermissionAuthorization.ts"
import {
  isFutureIso,
  touchApprovalDocument,
} from "./studioAgentLoopApprovalStoreDocument.ts"
import type {
  ApprovalDocument,
  IssuedApprovalRecord,
  WriteApprovalDecision,
} from "./studioAgentLoopApprovalStoreTypes.ts"

export function restoreStartedWriteAuthorizationInDocument(input: {
  document: ApprovalDocument
  now: string
  issued: IssuedApprovalRecord
  relatedPausedAuthorizations: IssuedApprovalRecord[]
  resumeAttemptId: string
  authorizationValidUntil: string
  buildAuthorization: (input: {
      source: "user_approved_once"
    reason: string
    permissionRef: string
  }) => CodevalancheWorkspaceAgentLoopWriteAuthorization
}): WriteApprovalDecision {
  const sameStartedAttempt =
    input.issued.activeResumeAttemptId === input.resumeAttemptId &&
    Boolean(input.issued.resumeStartedAt)
  const competingActiveAttempt = input.relatedPausedAuthorizations.some((candidate) =>
    candidate.permissionRef !== input.issued.permissionRef && Boolean(candidate.activeResumeAttemptId)
  )
  if (!sameStartedAttempt || competingActiveAttempt) {
    return { status: "conflict", reason: "The started resume attempt does not match this authorization." }
  }
  if (
    input.issued.revokedAt !== null ||
    !isFutureIso(input.issued.expiresAt, input.now) ||
    !isFutureIso(input.authorizationValidUntil, input.now)
  ) {
    return { status: "blocked", reason: "The started resume authorization is no longer current." }
  }
  const current = resolveCurrentResumeApproval(input.document, input.issued)
  if (!current) {
    return { status: "blocked", reason: "The permission that started this resume is no longer active." }
  }
  const restored = input.buildAuthorization({
    source: current.source,
    reason: current.reason,
    permissionRef: input.issued.permissionRef,
  })
  if (restored.requestHash !== input.issued.requestHash) {
    throw new Error("studio_permission_resume_request_hash_mismatch")
  }
  input.issued.fingerprints = appendAuthorizationFingerprint(
    input.issued.fingerprints,
    fingerprintCodevalancheStudioWriteAuthorization(restored),
  )
  touchApprovalDocument(input.document, input.now)
  return { status: "allowed", authorization: restored }
}
