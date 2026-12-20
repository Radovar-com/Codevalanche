import type {
  CodevalancheWorkspaceAgentLoopWriteAuthorization,
} from "./studioAgentLoopPermission.ts"
import {
  appendAuthorizationFingerprint,
  approvalRequiredForResume,
  ensurePendingApprovalRequest,
  fingerprintCodevalancheStudioWriteAuthorization,
  resolveCurrentResumeApproval,
} from "./studioAgentLoopPermissionAuthorization.ts"
import {
  addMs,
  expireApprovalDocumentRecords,
  isFutureIso,
  minIso,
  touchApprovalDocument,
  trimApprovalDocument,
} from "./studioAgentLoopApprovalStoreDocument.ts"
import {
  PAUSED_RESUME_LEASE_TTL_MS,
  type ApprovalDocument,
  type ApprovalScope,
  type PausedApprovalAbandonResult,
  type WriteApprovalDecision,
} from "./studioAgentLoopApprovalStoreTypes.ts"
import { restoreStartedWriteAuthorizationInDocument } from "./studioAgentLoopPermissionStartedResumeRestore.ts"

export function bindPausedRunAuthorizationInDocument(input: {
  document: ApprovalDocument
  now: string
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
  pausedRunId: string
}): boolean {
  const issued = input.document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === input.authorization.permissionRef
  )
  if (
    !issued ||
    issued.requestHash !== input.authorization.requestHash ||
    !issued.fingerprints.includes(fingerprintCodevalancheStudioWriteAuthorization(input.authorization)) ||
    (issued.pausedRunId !== null && issued.pausedRunId !== input.pausedRunId)
  ) return false
  if (issued.completedPausedRunId && issued.completedPausedRunId !== input.pausedRunId) return false
  issued.pausedRunId = input.pausedRunId
  trimApprovalDocument(input.document)
  touchApprovalDocument(input.document, input.now)
  return true
}

export function unbindPausedRunAuthorizationInDocument(input: {
  document: ApprovalDocument
  now: string
  permissionRef: string
  pausedRunId: string
}): boolean {
  const issued = input.document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === input.permissionRef &&
    candidate.pausedRunId === input.pausedRunId
  )
  if (
    !issued ||
    issued.activeResumeAttemptId ||
    issued.completedPausedRunId === input.pausedRunId
  ) return false
  issued.pausedRunId = null
  touchApprovalDocument(input.document, input.now)
  return true
}

export function abandonPausedRunAuthorizationInDocument(input: {
  document: ApprovalDocument
  now: string
  scope: ApprovalScope
  permissionRef: string
  pausedRunId: string
  authorization?: CodevalancheWorkspaceAgentLoopWriteAuthorization
}): PausedApprovalAbandonResult {
  const issued = input.document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === input.permissionRef
  )
  if (!issued) return { status: "missing" }
  if (
    input.authorization && (
      input.authorization.permissionRef !== input.permissionRef ||
      input.authorization.workspaceId !== input.scope.workspaceId ||
      input.authorization.serverAuthority.tenantId !== input.scope.tenantId ||
      input.authorization.serverAuthority.userId !== input.scope.userId ||
      issued.requestHash !== input.authorization.requestHash ||
      !issued.fingerprints.includes(fingerprintCodevalancheStudioWriteAuthorization(input.authorization))
    )
  ) return { status: "mismatch" }
  if (issued.pausedRunId !== input.pausedRunId) {
    return issued.revokedAt !== null ||
      issued.completedPausedRunId !== null ||
      !isFutureIso(issued.expiresAt, input.now)
      ? { status: "terminal" }
      : { status: "mismatch" }
  }
  if (issued.completedPausedRunId === input.pausedRunId) {
    return { status: "completed" }
  }
  issued.activeResumeAttemptId = null
  issued.resumeLeaseExpiresAt = null
  issued.resumeStartedAt = null
  issued.pausedRunId = null
  issued.revokedAt = input.now
  for (const approval of input.document.approvalRequests) {
    if (approval.pausedRunId === input.pausedRunId && approval.state === "pending") {
      approval.state = "revoked"
      approval.decidedAt = input.now
    }
  }
  touchApprovalDocument(input.document, input.now)
  return { status: "abandoned" }
}

export function reratifyWriteAuthorizationInDocument(input: {
  document: ApprovalDocument
  now: string
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
  pausedRunId: string
  resumeAttemptId: string
  approvalRequestId?: string | null
  restoreStartedAttempt?: boolean
  authorizationValidUntil: string
  idGenerator: () => string
  buildAuthorization: (input: {
      source: "user_approved_once"
    reason: string
    permissionRef: string
  }) => CodevalancheWorkspaceAgentLoopWriteAuthorization
}): WriteApprovalDecision {
  const { document, now } = input
  expireApprovalDocumentRecords(document, now)
  const issued = document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === input.authorization.permissionRef
  )
  const fingerprint = fingerprintCodevalancheStudioWriteAuthorization(input.authorization)
  if (
    !issued ||
    issued.requestHash !== input.authorization.requestHash ||
    !issued.fingerprints.includes(fingerprint) ||
    (issued.pausedRunId !== null && issued.pausedRunId !== input.pausedRunId)
  ) {
    return approvalRequiredForResume(
      "The paused run authorization is missing, altered, or belongs to another run.",
    )
  }

  const relatedPausedAuthorizations = document.issuedAuthorizations.filter((candidate) =>
    candidate.pausedRunId === input.pausedRunId
  )
  if (relatedPausedAuthorizations.some((candidate) =>
    candidate.completedPausedRunId === input.pausedRunId
  )) {
    return { status: "conflict", reason: "This paused run has already completed." }
  }
  if (input.restoreStartedAttempt) return restoreStartedWriteAuthorizationInDocument({
    ...input, issued, relatedPausedAuthorizations,
  })
  if (relatedPausedAuthorizations.some((candidate) =>
    candidate.activeResumeAttemptId && (
      candidate.resumeStartedAt !== null && candidate.resumeStartedAt !== undefined ||
      candidate.resumeLeaseExpiresAt && isFutureIso(candidate.resumeLeaseExpiresAt, now)
    )
  )) {
    return { status: "conflict", reason: "This paused run is already being resumed." }
  }
  for (const candidate of relatedPausedAuthorizations) {
    if (
      candidate.activeResumeAttemptId &&
      !candidate.resumeStartedAt &&
      (!candidate.resumeLeaseExpiresAt || !isFutureIso(candidate.resumeLeaseExpiresAt, now))
    ) {
      candidate.activeResumeAttemptId = null
      candidate.resumeLeaseExpiresAt = null
    }
  }

  const current = issued.revokedAt === null && isFutureIso(issued.expiresAt, now)
    ? resolveCurrentResumeApproval(document, issued)
    : null
  if (current) {
    const reratified = input.buildAuthorization({
      source: current.source,
      reason: current.reason,
      permissionRef: issued.permissionRef,
    })
    if (reratified.requestHash !== issued.requestHash) {
      throw new Error("studio_permission_resume_request_hash_mismatch")
    }
    issued.pausedRunId = input.pausedRunId
    issued.activeResumeAttemptId = input.resumeAttemptId
    issued.resumeLeaseExpiresAt = addMs(now, PAUSED_RESUME_LEASE_TTL_MS)
    issued.resumeStartedAt = null
    issued.fingerprints = appendAuthorizationFingerprint(
      issued.fingerprints,
      fingerprintCodevalancheStudioWriteAuthorization(reratified),
    )
    touchApprovalDocument(document, now)
    return { status: "allowed", authorization: reratified }
  }

  const resumeApproval = input.approvalRequestId
    ? document.approvalRequests.find((candidate) =>
        candidate.id === input.approvalRequestId &&
        candidate.requestHash === issued.requestHash &&
        candidate.pausedRunId === input.pausedRunId &&
        candidate.state === "approved_once"
      ) ?? null
    : null
  if (!resumeApproval) {
    const pending = ensurePendingApprovalRequest({
      document,
      now,
      intentId: `resume:${input.pausedRunId}`,
      requestHash: issued.requestHash,
      pausedRunId: input.pausedRunId,
      idGenerator: input.idGenerator,
    })
    touchApprovalDocument(document, now)
    return approvalRequiredForResume(
      "The paused run needs a fresh server-recorded approval before it can continue.",
      pending.id,
    )
  }

  const source = "user_approved_once" as const
  const reratified = input.buildAuthorization({
    source,
    reason: "Resumed with a fresh one-time approval bound to this paused run.",
    permissionRef: issued.permissionRef,
  })
  if (reratified.requestHash !== issued.requestHash) {
    throw new Error("studio_permission_resume_request_hash_mismatch")
  }
  const expiresAt = minIso(input.authorizationValidUntil, resumeApproval.expiresAt)
  if (!isFutureIso(expiresAt, now)) {
    const pending = ensurePendingApprovalRequest({
      document,
      now,
      intentId: `resume:${input.pausedRunId}`,
      requestHash: issued.requestHash,
      pausedRunId: input.pausedRunId,
      idGenerator: input.idGenerator,
    })
    touchApprovalDocument(document, now)
    return approvalRequiredForResume("The resume approval expired.", pending.id)
  }
  if (resumeApproval.state === "approved_once") {
    resumeApproval.state = "consumed"
    resumeApproval.consumedAt = now
  }
  issued.source = source
  issued.approvalRequestId = resumeApproval.id
  issued.fingerprints = appendAuthorizationFingerprint(
    issued.fingerprints,
    fingerprintCodevalancheStudioWriteAuthorization(reratified),
  )
  issued.expiresAt = expiresAt
  issued.pausedRunId = input.pausedRunId
  issued.revokedAt = null
  issued.activeResumeAttemptId = input.resumeAttemptId
  issued.resumeLeaseExpiresAt = addMs(now, PAUSED_RESUME_LEASE_TTL_MS)
  issued.resumeStartedAt = null
  issued.completedPausedRunId = null
  trimApprovalDocument(document)
  touchApprovalDocument(document, now)
  return { status: "allowed", authorization: reratified }
}

export function startPausedResumeInDocument(input: {
  document: ApprovalDocument
  now: string
  permissionRef: string
  pausedRunId: string
  resumeAttemptId: string
}): boolean {
  const issued = input.document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === input.permissionRef &&
    candidate.pausedRunId === input.pausedRunId
  )
  if (
    !issued ||
    issued.activeResumeAttemptId !== input.resumeAttemptId ||
    issued.completedPausedRunId === input.pausedRunId
  ) return false
  issued.resumeStartedAt = input.now
  touchApprovalDocument(input.document, input.now)
  return true
}

export function finishPausedResumeInDocument(input: {
  document: ApprovalDocument
  now: string
  permissionRef: string
  pausedRunId: string
  resumeAttemptId: string
  outcome: "completed" | "failed"
}): boolean {
  const issued = input.document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === input.permissionRef &&
    candidate.pausedRunId === input.pausedRunId
  )
  if (
    input.outcome === "completed" &&
    issued?.completedPausedRunId === input.pausedRunId &&
    !issued.activeResumeAttemptId
  ) return true
  if (!issued || issued.activeResumeAttemptId !== input.resumeAttemptId) return false
  if (input.outcome === "completed" && !issued.resumeStartedAt) return false
  issued.activeResumeAttemptId = null
  issued.resumeLeaseExpiresAt = null
  issued.resumeStartedAt = null
  if (input.outcome === "completed") issued.completedPausedRunId = input.pausedRunId
  touchApprovalDocument(input.document, input.now)
  return true
}
