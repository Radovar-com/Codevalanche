import type { CodevalancheStudioTechnicalApprovalCategory } from "../studio/codevalancheStudioTechnicalApprovals.ts"
import type { CodevalancheWorkspaceAgentLoopWriteAuthorization } from "./studioAgentLoopPermission.ts"

export const CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT =
  "codevalanche.studio.approval-store.v1" as const
export const PENDING_APPROVAL_TTL_MS = 10 * 60 * 1_000
export const DECIDED_APPROVAL_TTL_MS = 24 * 60 * 60 * 1_000
export const PAUSED_RESUME_LEASE_TTL_MS = 30 * 60 * 1_000
export const MAX_APPROVAL_REQUESTS = 512
export const MAX_ISSUED_AUTHORIZATIONS = 2_048

export type ApprovalStoreEnv = Record<string, string | undefined> & {
  CODEVALANCHE_STUDIO_APPROVAL_STORE_ROOT?: string
  CODEVALANCHE_DESKTOP_USER_DATA_DIR?: string
  LOCALAPPDATA?: string
  APPDATA?: string
  HOME?: string
  USERPROFILE?: string
  VERCEL?: string
  NODE_ENV?: string
}

type StudioApprovalStoreAddress = {
  tenantId: string
  userId: string
  workspaceId: string
}

export type { StudioApprovalStoreAddress as ApprovalScope }

export type ApprovalRequestState =
  | "pending"
  | "approved_once"
  | "consumed"
  | "denied"
  | "expired"
  | "revoked"

export type ApprovalRequestRecord = {
  id: string
  category: CodevalancheStudioTechnicalApprovalCategory
  intentId: string
  requestHash: string
  state: ApprovalRequestState
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  consumedAt: string | null
  pausedRunId: string | null
}

export type IssuedApprovalRecord = {
  permissionRef: string
  category: "workspace_file_edits"
  source: "user_approved_once"
  requestHash: string
  approvalRequestId: string
  fingerprints: string[]
  createdAt: string
  expiresAt: string
  pausedRunId: string | null
  revokedAt: string | null
  activeResumeAttemptId?: string | null
  resumeLeaseExpiresAt?: string | null
  resumeStartedAt?: string | null
  completedPausedRunId?: string | null
}

export type ApprovalDocument = {
  format: typeof CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT
  revision: number
  tenantId: string
  userId: string
  workspaceId: string
  approvalRequests: ApprovalRequestRecord[]
  issuedAuthorizations: IssuedApprovalRecord[]
  createdAt: string
  updatedAt: string
}

export type WriteApprovalDecision =
  | { status: "allowed"; authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization }
  | {
      status: "approval_required"
      reason: string
      request?: {
        id: string
        category: "workspace_file_edits"
        actionLabel: string
        detail: string
        riskLabel: string
      }
    }
  | { status: "blocked"; reason: string }
  | { status: "conflict"; reason: string }

export type ApprovalChoice = "allow_once" | "deny"

export type PausedApprovalAbandonResult =
  | { status: "abandoned" }
  | { status: "completed" }
  | { status: "terminal" }
  | { status: "missing" }
  | { status: "mismatch" }

export class CodevalancheStudioApprovalStoreError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "CodevalancheStudioApprovalStoreError"
    this.status = status
  }
}
