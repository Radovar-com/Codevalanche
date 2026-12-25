import { getEnvironment } from '../../config/environment.ts'
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"

import type { CodevalancheStudioTechnicalApprovalCategory } from "../studio/codevalancheStudioTechnicalApprovals.ts"
import type { CodevalancheWorkspaceAgentLoopWriteAuthorization } from "./studioAgentLoopPermission.ts"
import {
  ensurePendingApprovalRequest,
  fingerprintCodevalancheStudioWriteAuthorization,
  isIssuedAuthorizationCurrentInDocument,
} from "./studioAgentLoopPermissionAuthorization.ts"
import {
  decideApprovalInDocument,
  touchApprovalDocument,
} from "./studioAgentLoopApprovalStoreDocument.ts"
import {
  mutateApprovalDocument,
  mutateApprovalDocumentAsync,
  readApprovalDocument,
  resolveCodevalancheStudioApprovalStoreRoot,
  withApprovalCommitLease,
} from "./studioAgentLoopApprovalStorePersistence.ts"
import {
  PAUSED_RESUME_LEASE_TTL_MS,
  CodevalancheStudioApprovalStoreError,
  type ApprovalChoice,
  type ApprovalDocument,
  type ApprovalRequestState,
  type ApprovalScope,
  type ApprovalStoreEnv,
  type WriteApprovalDecision,
} from "./studioAgentLoopApprovalStoreTypes.ts"
import {
  abandonPausedRunAuthorizationInDocument,
  bindPausedRunAuthorizationInDocument,
  finishPausedResumeInDocument,
  reratifyWriteAuthorizationInDocument,
  startPausedResumeInDocument,
  unbindPausedRunAuthorizationInDocument,
} from "./studioAgentLoopPermissionResumeTransitions.ts"
import {
  admitRiskyWriteWithExactApproval,
  resolveWriteAuthorizationInDocument,
} from "./studioAgentLoopWriteApprovalTransitions.ts"

export { fingerprintCodevalancheStudioWriteAuthorization }
export { resolveCodevalancheStudioApprovalStoreRoot }
export { CodevalancheStudioApprovalStoreError }
export type { ApprovalScope as CodevalancheStudioApprovalScope }
export type CodevalancheStudioWriteApprovalDecision = WriteApprovalDecision
export type CodevalancheStudioApprovalDecisionResult = {
  approvalRequestId: string
  state: ApprovalRequestState
  category: CodevalancheStudioTechnicalApprovalCategory
  pausedRunId: string | null
}

export class CodevalancheStudioApprovalStore {
  readonly rootDir: string
  private readonly now: () => Date
  private readonly idGenerator: () => string

  constructor(input: { rootDir: string; now?: () => Date; idGenerator?: () => string }) {
    if (!path.isAbsolute(input.rootDir)) throw new Error("studio_approval_store_requires_absolute_root")
    this.rootDir = path.resolve(input.rootDir)
    this.now = input.now ?? (() => new Date())
    this.idGenerator = input.idGenerator ?? randomUUID
  }

  isIssuedAuthorizationCurrent(input: {
    scope: ApprovalScope
    authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
  }) {
    const { document } = this.readDocument(input.scope)
    return isIssuedAuthorizationCurrentInDocument(document, input.authorization, this.now().toISOString())
  }

  async withIssuedAuthorizationCommitLease<T>(input: {
    scope: ApprovalScope
    authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
    commit: () => Promise<T>
  }): Promise<T> {
    return withApprovalCommitLease({
      rootDir: this.rootDir,
      scope: input.scope,
      now: this.now,
      commit: async (document, now) => {
        if (!isIssuedAuthorizationCurrentInDocument(document, input.authorization, now)) {
          throw new CodevalancheStudioApprovalStoreError("studio_write_approval_not_current_at_commit", 403)
        }
        return input.commit()
      },
    })
  }

  decideApproval(input: {
    scope: ApprovalScope
    approvalRequestId: string
    decision: ApprovalChoice
  }): CodevalancheStudioApprovalDecisionResult {
    return this.mutate(input.scope, (document, now) => decideApprovalInDocument({
      document,
      now,
      approvalRequestId: input.approvalRequestId,
      decision: input.decision,
    }))
  }

  decideApprovalAsync(input: {
    scope: ApprovalScope
    approvalRequestId: string
    decision: ApprovalChoice
  }): Promise<CodevalancheStudioApprovalDecisionResult> {
    return this.mutateAsync(input.scope, (document, now) => decideApprovalInDocument({
      document,
      now,
      approvalRequestId: input.approvalRequestId,
      decision: input.decision,
    }))
  }

  bindKernelPauseApprovalRequest(input: {
    scope: ApprovalScope
    category: CodevalancheStudioTechnicalApprovalCategory
    kernelApprovalId: string
    pausedRunId: string
  }): { approvalRequestId: string } {
    const requestHash = createHash("sha256").update(JSON.stringify({
      kind: "codevalanche.studio.kernel-pause-approval.v2",
      workspaceId: input.scope.workspaceId,
      pausedRunId: input.pausedRunId,
      kernelApprovalId: input.kernelApprovalId,
      category: input.category,
    })).digest("hex")
    return this.mutate(input.scope, (document, now) => {
      const request = ensurePendingApprovalRequest({
        document,
        now,
        intentId: input.kernelApprovalId,
        requestHash,
        category: input.category,
        pendingTtlMs: PAUSED_RESUME_LEASE_TTL_MS,
        pausedRunId: input.pausedRunId,
        idGenerator: this.idGenerator,
      })
      touchApprovalDocument(document, now)
      return { approvalRequestId: request.id }
    })
  }

  resolveWriteAuthorization(input: {
    scope: ApprovalScope
    requestHash: string
    intentId: string
    approvalRequestId?: string | null
    authorizationValidUntil: string
    buildAuthorization: (input: {
      source: "user_approved_once"
      reason: string
      permissionRef: string
    }) => CodevalancheWorkspaceAgentLoopWriteAuthorization
  }): WriteApprovalDecision {
    return this.mutate(input.scope, (document, now) => resolveWriteAuthorizationInDocument({
      document,
      now,
      requestHash: input.requestHash,
      intentId: input.intentId,
      approvalRequestId: input.approvalRequestId,
      authorizationValidUntil: input.authorizationValidUntil,
      idGenerator: this.idGenerator,
      buildAuthorization: input.buildAuthorization,
    }))
  }

  requestRiskyWriteApproval(input: {
    scope: ApprovalScope
    authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
    riskyPaths: readonly string[]
  }): WriteApprovalDecision {
    void input.riskyPaths
    return this.mutate(input.scope, (document, now) => admitRiskyWriteWithExactApproval({
      document,
      now,
      authorization: input.authorization,
    }))
  }

  bindPausedRunAuthorization(input: {
    scope: ApprovalScope
    authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
    pausedRunId: string
  }) {
    return this.mutate(input.scope, (document, now) => bindPausedRunAuthorizationInDocument({
      document, now, authorization: input.authorization, pausedRunId: input.pausedRunId,
    }))
  }

  unbindPausedRunAuthorization(input: { scope: ApprovalScope; permissionRef: string; pausedRunId: string }) {
    return this.mutate(input.scope, (document, now) => unbindPausedRunAuthorizationInDocument({
      document, now, permissionRef: input.permissionRef, pausedRunId: input.pausedRunId,
    }))
  }

  abandonPausedRunAuthorization(input: {
    scope: ApprovalScope
    permissionRef: string
    pausedRunId: string
    authorization?: CodevalancheWorkspaceAgentLoopWriteAuthorization
  }) {
    return this.mutate(input.scope, (document, now) => abandonPausedRunAuthorizationInDocument({
      document, now, scope: input.scope, permissionRef: input.permissionRef,
      pausedRunId: input.pausedRunId, authorization: input.authorization,
    }))
  }

  reratifyWriteAuthorization(input: {
    scope: ApprovalScope
    authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
    pausedRunId: string
    resumeAttemptId: string
    approvalRequestId?: string | null
    restoreStartedAttempt?: boolean
    authorizationValidUntil: string
    buildAuthorization: (input: {
      source: "user_approved_once"
      reason: string
      permissionRef: string
    }) => CodevalancheWorkspaceAgentLoopWriteAuthorization
  }): WriteApprovalDecision {
    return this.mutate(input.scope, (document, now) => reratifyWriteAuthorizationInDocument({
      document, now, authorization: input.authorization, pausedRunId: input.pausedRunId,
      resumeAttemptId: input.resumeAttemptId, approvalRequestId: input.approvalRequestId,
      restoreStartedAttempt: input.restoreStartedAttempt,
      authorizationValidUntil: input.authorizationValidUntil,
      idGenerator: this.idGenerator, buildAuthorization: input.buildAuthorization,
    }))
  }

  startPausedResume(input: {
    scope: ApprovalScope; permissionRef: string; pausedRunId: string; resumeAttemptId: string
  }) {
    return this.mutate(input.scope, (document, now) => startPausedResumeInDocument({ document, now, ...input }))
  }

  finishPausedResume(input: {
    scope: ApprovalScope; permissionRef: string; pausedRunId: string; resumeAttemptId: string
    outcome: "completed" | "failed"
  }) {
    return this.mutate(input.scope, (document, now) => finishPausedResumeInDocument({ document, now, ...input }))
  }

  private mutate<T>(scope: ApprovalScope, mutation: (document: ApprovalDocument, now: string) => T) {
    return mutateApprovalDocument({ rootDir: this.rootDir, scope, now: this.now, mutation })
  }

  private mutateAsync<T>(scope: ApprovalScope, mutation: (document: ApprovalDocument, now: string) => T) {
    return mutateApprovalDocumentAsync({ rootDir: this.rootDir, scope, now: this.now, mutation })
  }

  private readDocument(scope: ApprovalScope) {
    return readApprovalDocument({ rootDir: this.rootDir, scope, now: this.now })
  }
}

let defaultStore: CodevalancheStudioApprovalStore | null = null
let defaultStoreRoot: string | null = null

export function getCodevalancheStudioApprovalStore(env: ApprovalStoreEnv = getEnvironment()) {
  const rootDir = resolveCodevalancheStudioApprovalStoreRoot(env)
  if (!defaultStore || defaultStoreRoot !== rootDir) {
    defaultStore = new CodevalancheStudioApprovalStore({ rootDir })
    defaultStoreRoot = rootDir
  }
  return defaultStore
}
