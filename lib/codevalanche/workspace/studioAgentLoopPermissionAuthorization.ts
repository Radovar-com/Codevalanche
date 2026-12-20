import { createHash } from "node:crypto"

import type { CodevalancheStudioTechnicalApprovalCategory } from "../studio/codevalancheStudioTechnicalApprovals.ts"
import type {
  CodevalancheStudioAgentLoopWriteAuthorizationSource,
  CodevalancheWorkspaceAgentLoopWriteAuthorization,
} from "./studioAgentLoopPermission.ts"
import {
  addMs,
  isFutureIso,
  trimApprovalDocument,
} from "./studioAgentLoopApprovalStoreDocument.ts"
import {
  PENDING_APPROVAL_TTL_MS,
  type ApprovalDocument,
  type ApprovalRequestRecord,
  type IssuedApprovalRecord,
  type WriteApprovalDecision,
} from "./studioAgentLoopApprovalStoreTypes.ts"

export function fingerprintCodevalancheStudioWriteAuthorization(
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization,
): string {
  const fingerprint: Record<string, unknown> = {
    kind: authorization.kind,
    workspaceId: authorization.workspaceId,
    category: authorization.category,
    source: authorization.source,
    permissionRef: authorization.permissionRef,
    requestHash: authorization.requestHash,
    requiresHumanReview: authorization.requiresHumanReview,
    reason: authorization.reason,
    serverAuthority: {
      kind: authorization.serverAuthority.kind,
      action: authorization.serverAuthority.action,
      tenantId: authorization.serverAuthority.tenantId,
      userId: authorization.serverAuthority.userId,
      actorKind: authorization.serverAuthority.actorKind,
      requestId: authorization.serverAuthority.requestId,
      globalRoles: authorization.serverAuthority.globalRoles,
      projectRoles: authorization.serverAuthority.projectRoles,
      validUntil: authorization.serverAuthority.validUntil,
    },
  }
  // Preserve the exact legacy fingerprint for persisted paused runs that were
  // issued before apply-time risk admission carried the intent identity.
  if (authorization.intentId) fingerprint.intentId = authorization.intentId
  return createHash("sha256").update(JSON.stringify(fingerprint)).digest("hex")
}

export function isIssuedAuthorizationCurrentInDocument(
  document: ApprovalDocument,
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization,
  now: string,
) {
  const issued = document.issuedAuthorizations.find((candidate) =>
    candidate.permissionRef === authorization.permissionRef
  )
  return Boolean(
    issued &&
    issued.category === "workspace_file_edits" &&
    issued.requestHash === authorization.requestHash &&
    issued.fingerprints.includes(fingerprintCodevalancheStudioWriteAuthorization(authorization)) &&
    issued.revokedAt === null &&
    issued.completedPausedRunId === null &&
    isFutureIso(issued.expiresAt, now)
  )
}

export function appendAuthorizationFingerprint(existing: string[], next: string) {
  const original = existing[0]
  const unique = [...new Set([...existing, next])]
  if (unique.length <= 8) return unique
  return original
    ? [original, ...unique.filter((fingerprint) => fingerprint !== original).slice(-7)]
    : unique.slice(-8)
}

export function resolveCurrentResumeApproval(
  document: ApprovalDocument,
  issued: IssuedApprovalRecord,
): { source: CodevalancheStudioAgentLoopWriteAuthorizationSource; reason: string } | null {
  const approval = document.approvalRequests.find((candidate) =>
    candidate.id === issued.approvalRequestId &&
    candidate.requestHash === issued.requestHash &&
    candidate.state === "consumed"
  )
  return approval ? {
    source: "user_approved_once",
    reason: "Resumed with the consumed one-time approval bound to this paused run.",
  } : null
}

export function ensurePendingApprovalRequest(input: {
  document: ApprovalDocument
  now: string
  intentId: string
  requestHash: string
  /** Defaults to the write-authority category; kernel pauses pass their own. */
  category?: CodevalancheStudioTechnicalApprovalCategory
  /** Defaults to the composer approval TTL; kernel pauses pass a longer one. */
  pendingTtlMs?: number
  pausedRunId?: string | null
  idGenerator: () => string
}): ApprovalRequestRecord {
  const category = input.category ?? "workspace_file_edits"
  const pendingTtlMs = input.pendingTtlMs ?? PENDING_APPROVAL_TTL_MS
  const pausedRunId = input.pausedRunId ?? null
  const existing = input.document.approvalRequests.find((candidate) =>
    candidate.category === category &&
    candidate.intentId === input.intentId &&
    candidate.requestHash === input.requestHash &&
    candidate.pausedRunId === pausedRunId &&
    candidate.state === "pending" &&
    isFutureIso(candidate.expiresAt, input.now)
  )
  if (existing) return existing
  const request: ApprovalRequestRecord = {
    id: `studio-approval:${input.idGenerator()}`,
    category,
    intentId: input.intentId,
    requestHash: input.requestHash,
    state: "pending",
    createdAt: input.now,
    expiresAt: addMs(input.now, pendingTtlMs),
    decidedAt: null,
    consumedAt: null,
    pausedRunId,
  }
  input.document.approvalRequests.push(request)
  trimApprovalDocument(input.document)
  return request
}

export function approvalRequired(reason: string, id: string): WriteApprovalDecision {
  return {
    status: "approval_required",
    reason,
    request: {
      id,
      category: "workspace_file_edits",
      actionLabel: "Apply workspace changes",
      detail: "Codevalanche needs permission before editing files in this project.",
      riskLabel: "Workspace guards still block protected paths and secrets.",
    },
  }
}

export function approvalRequiredForResume(
  reason: string,
  approvalRequestId?: string,
): WriteApprovalDecision {
  return {
    status: "approval_required",
    reason,
    ...(approvalRequestId
      ? {
          request: {
            id: approvalRequestId,
            category: "workspace_file_edits" as const,
            actionLabel: "Re-authorize workspace changes",
            detail: reason,
            riskLabel: "The paused run remains intact until permission is restored.",
          },
        }
      : {}),
  }
}
