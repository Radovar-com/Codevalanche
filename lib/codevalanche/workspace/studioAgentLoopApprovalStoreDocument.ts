import {
  CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT,
  DECIDED_APPROVAL_TTL_MS,
  MAX_APPROVAL_REQUESTS,
  MAX_ISSUED_AUTHORIZATIONS,
  CodevalancheStudioApprovalStoreError,
  type ApprovalChoice,
  type ApprovalDocument,
  type ApprovalRequestRecord,
  type ApprovalScope,
  type IssuedApprovalRecord,
} from "./studioAgentLoopApprovalStoreTypes.ts"
import { isRecord } from "../../isRecord.ts"

export function createApprovalDocument(scope: ApprovalScope, now: string): ApprovalDocument {
  return {
    format: CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT,
    revision: 0,
    tenantId: scope.tenantId,
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    approvalRequests: [],
    issuedAuthorizations: [],
    createdAt: now,
    updatedAt: now,
  }
}

export function decideApprovalInDocument(input: {
  document: ApprovalDocument
  now: string
  approvalRequestId: string
  decision: ApprovalChoice
}) {
  expireApprovalDocumentRecords(input.document, input.now)
  const request = input.document.approvalRequests.find(
    (candidate) => candidate.id === input.approvalRequestId,
  )
  if (!request) throw new CodevalancheStudioApprovalStoreError("approval_not_found", 404)
  if (request.state === "expired") {
    throw new CodevalancheStudioApprovalStoreError("approval_expired", 410)
  }
  const targetState = input.decision === "allow_once" ? "approved_once" : "denied"
  if (request.state !== "pending") {
    if (request.state === targetState || (targetState === "approved_once" && request.state === "consumed")) {
      return {
        approvalRequestId: request.id,
        state: request.state,
        category: request.category,
        pausedRunId: request.pausedRunId,
      }
    }
    throw new CodevalancheStudioApprovalStoreError("approval_already_decided", 409)
  }
  request.state = targetState
  request.decidedAt = input.now
  if (targetState === "approved_once") {
    request.expiresAt = addMs(input.now, DECIDED_APPROVAL_TTL_MS)
  }
  touchApprovalDocument(input.document, input.now)
  return {
    approvalRequestId: request.id,
    state: request.state,
    category: request.category,
    pausedRunId: request.pausedRunId,
  }
}

export function parseApprovalDocument(value: unknown, scope: ApprovalScope): ApprovalDocument {
  if (!isRecord(value)
    || (value.format !== CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT
      && value.format !== "creator.studio.approval-store.v1")) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_corrupt:invalid_format", 500)
  }
  if (
    value.tenantId !== scope.tenantId ||
    value.userId !== scope.userId ||
    value.workspaceId !== scope.workspaceId
  ) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_scope_mismatch", 500)
  }
  if (!Number.isInteger(value.revision) || Number(value.revision) < 0) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_corrupt:invalid_revision", 500)
  }
  if (!isIsoTimestamp(value.createdAt) || !isIsoTimestamp(value.updatedAt)) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_corrupt:invalid_timestamps", 500)
  }
  if (!Array.isArray(value.approvalRequests) || !Array.isArray(value.issuedAuthorizations)) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_corrupt:invalid_collections", 500)
  }
  const document = { ...value, format: CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT } as unknown as ApprovalDocument
  if (
    !document.approvalRequests.every(isApprovalRequest) ||
    !document.issuedAuthorizations.every(isIssuedApproval)
  ) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_corrupt:invalid_record", 500)
  }
  return document
}

export function touchApprovalDocument(document: ApprovalDocument, now: string) {
  document.revision += 1
  document.updatedAt = now
}

export function expireApprovalDocumentRecords(document: ApprovalDocument, now: string) {
  for (const request of document.approvalRequests) {
    if (
      (request.state === "pending" || request.state === "approved_once") &&
      !isFutureIso(request.expiresAt, now)
    ) request.state = "expired"
  }
}

export function trimApprovalDocument(document: ApprovalDocument) {
  const protectedIssued = new Set(
    document.issuedAuthorizations.filter((issued) =>
      issued.pausedRunId !== null || issued.activeResumeAttemptId != null
    ),
  )
  trimWithProtected(document.issuedAuthorizations, MAX_ISSUED_AUTHORIZATIONS, protectedIssued)
  const protectedApprovalIds = new Set(
    document.issuedAuthorizations.map((issued) => issued.approvalRequestId),
  )
  const protectedRequests = new Set(
    document.approvalRequests.filter((request) =>
      request.state === "pending" || protectedApprovalIds.has(request.id)
    ),
  )
  trimWithProtected(document.approvalRequests, MAX_APPROVAL_REQUESTS, protectedRequests)
}

export function addMs(value: string, milliseconds: number) {
  return new Date(Date.parse(value) + milliseconds).toISOString()
}

export function minIso(...values: Array<string | null | undefined>) {
  const valid = values.filter((value): value is string => Boolean(value && isIsoTimestamp(value)))
  return valid.reduce((minimum, value) => Date.parse(value) < Date.parse(minimum) ? value : minimum)
}

export function isFutureIso(value: string, now: string) {
  return isIsoTimestamp(value) && Date.parse(value) > Date.parse(now)
}

function trimWithProtected<T>(values: T[], limit: number, protectedValues: Set<T>) {
  if (values.length <= limit) return
  const removable = values.filter((value) => !protectedValues.has(value))
  const removeCount = Math.min(values.length - limit, removable.length)
  const removeSet = new Set(removable.slice(0, removeCount))
  if (removeSet.size > 0) values.splice(0, values.length, ...values.filter((value) => !removeSet.has(value)))
}

function isApprovalRequest(value: unknown): value is ApprovalRequestRecord {
  if (!isRecord(value)) return false
  return typeof value.id === "string" &&
    isApprovalCategory(value.category) &&
    typeof value.intentId === "string" &&
    isHash(value.requestHash) &&
    ["pending", "approved_once", "consumed", "denied", "expired", "revoked"].includes(String(value.state)) &&
    isIsoTimestamp(value.createdAt) &&
    isIsoTimestamp(value.expiresAt) &&
    isNullableIso(value.decidedAt) &&
    isNullableIso(value.consumedAt) &&
    (value.pausedRunId === null || typeof value.pausedRunId === "string")
}

function isIssuedApproval(value: unknown): value is IssuedApprovalRecord {
  if (!isRecord(value)) return false
  return typeof value.permissionRef === "string" &&
    value.category === "workspace_file_edits" &&
    value.source === "user_approved_once" &&
    isHash(value.requestHash) &&
    typeof value.approvalRequestId === "string" &&
    Array.isArray(value.fingerprints) && value.fingerprints.every((item) => isHash(item)) &&
    isIsoTimestamp(value.createdAt) && isIsoTimestamp(value.expiresAt) &&
    (value.pausedRunId === null || typeof value.pausedRunId === "string") &&
    isNullableIso(value.revokedAt)
}

function isApprovalCategory(value: unknown) {
  return value === "workspace_file_edits" || value === "terminal_exec" ||
    value === "browser_preview" || value === "network_access"
}

function isHash(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}

function isNullableIso(value: unknown) {
  return value === null || isIsoTimestamp(value)
}

function isIsoTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
}

