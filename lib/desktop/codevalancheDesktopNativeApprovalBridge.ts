import { isRecord } from "../isRecord.ts"
import { isApprovalId, isApprovalScope, operationContracts, type ApprovalScope as CodevalancheDesktopNativeApprovalScope } from "../generated/contracts/agent-actions/index.ts"

const { approvalGrants, approvalDecisions, invalidInputErrors } = operationContracts["runs.approve"].policy.values

export type CodevalancheDesktopNativeApprovalDecision = typeof approvalDecisions[number]

export type CodevalancheDesktopNativeApprovalRequest = Readonly<{
  runId: string
  approvalId: string
  /**
   * The harness whose OWN question this is. `deepseek-harness` joined when the
   * local-model executor was wired: a local harness asks for permission the
   * same way a native CLI does, and must be answered through the same contract
   * rather than auto-approved from a permission mode.
   */
  harnessId: "codex" | "claude-code" | "deepseek-harness" | "zcode" | "acp" | "opencode" | "pi" | "muse"
  method: string
  scope: CodevalancheDesktopNativeApprovalScope
  signal?: AbortSignal
}>

export type { CodevalancheDesktopNativeApprovalScope }
export type CodevalancheDesktopNativeApprovalGrant = typeof approvalGrants[number]

export type CodevalancheDesktopNativeApprovalDecisionInput = Readonly<{
  approvalId: string
  scope: CodevalancheDesktopNativeApprovalScope
  grant: CodevalancheDesktopNativeApprovalGrant
  decision: CodevalancheDesktopNativeApprovalDecision
  expectedRequestEventRef?: unknown
  expectedRequestRevision?: unknown
}>

type PendingNativeApproval = CodevalancheDesktopNativeApprovalRequest & {
  resolve: (decision: CodevalancheDesktopNativeApprovalDecision) => void
  reject: (error: Error) => void
  removeAbortListener: () => void
}

type CodevalancheDesktopNativeApprovalGlobal = typeof globalThis & {
  __codevalancheDesktopNativeApprovals?: Map<string, PendingNativeApproval>
}

function pendingNativeApprovals(): Map<string, PendingNativeApproval> {
  const target = globalThis as CodevalancheDesktopNativeApprovalGlobal
  target.__codevalancheDesktopNativeApprovals ??= new Map()
  return target.__codevalancheDesktopNativeApprovals
}

export function waitForCodevalancheDesktopNativeApproval(
  request: CodevalancheDesktopNativeApprovalRequest,
): Promise<CodevalancheDesktopNativeApprovalDecision> {
  const pending = pendingNativeApprovals()
  if (pending.has(request.approvalId)) {
    return Promise.reject(new Error("native_approval_identity_already_pending"))
  }
  if (request.signal?.aborted) {
    return Promise.reject(new Error("native_approval_cancelled"))
  }
  return new Promise((resolve, reject) => {
    const cancel = () => {
      const active = pending.get(request.approvalId)
      if (!active || active.runId !== request.runId) return
      pending.delete(request.approvalId)
      active.removeAbortListener()
      reject(new Error("native_approval_cancelled"))
    }
    request.signal?.addEventListener("abort", cancel, { once: true })
    pending.set(request.approvalId, {
      ...request,
      resolve,
      reject,
      removeAbortListener: () => request.signal?.removeEventListener("abort", cancel),
    })
  })
}

/**
 * Audit TR-11 (26 Sep 2026): whether an answer to this native request can still
 * reach the agent that asked (it waits inside this process). After a restart,
 * or once the run ended, nobody does, and the answer must not be journaled.
 */
export function hasCodevalancheDesktopNativeApprovalWaiter(input: {
  runId: string
  approvalId: string
  scope: string
}): boolean {
  const request = pendingNativeApprovals().get(input.approvalId)
  return Boolean(request && request.runId === input.runId && request.scope === input.scope)
}

/**
 * Hands the person's answer to the agent that waits for it. Returns whether it
 * was DELIVERED: false when nobody waits any more (a Stop or the harness ending
 * cancelled the waiter first). Nothing is kept for later: an answer that was not
 * delivered is never handed to a waiter that comes after (F15).
 */
export function resolveCodevalancheDesktopNativeApproval(input: {
  runId: string
  approvalId: string
  scope: CodevalancheDesktopNativeApprovalScope
  decision: CodevalancheDesktopNativeApprovalDecision
}): boolean {
  const pending = pendingNativeApprovals()
  const request = pending.get(input.approvalId)
  if (!request || request.runId !== input.runId || request.scope !== input.scope) return false
  pending.delete(input.approvalId)
  request.removeAbortListener()
  request.resolve(input.decision)
  return true
}

export function parseCodevalancheDesktopNativeApprovalDecisionInput(
  value: unknown,
): { ok: true } & CodevalancheDesktopNativeApprovalDecisionInput | ReturnType<typeof invalidApprovalInput> {
  if (!isRecord(value)) return invalidApprovalInput()
  const { approvalId, scope } = value
  if (!isApprovalId(approvalId) || !isApprovalScope(scope)) return invalidApprovalInput()
  // Both lists are emitted in the same order from the engine's grant enum.
  const index = approvalGrants.findIndex(candidate => candidate === value.grant)
  const grant = approvalGrants[index], decision = approvalDecisions[index]
  if (grant === undefined || decision === undefined) return invalidApprovalInput()
  return {
    ok: true, approvalId, scope, grant, decision,
    // Preserve supplied legacy values, including null, for the occurrence check.
    ...(Object.hasOwn(value, "expectedRequestEventRef") ? { expectedRequestEventRef: value.expectedRequestEventRef } : {}),
    ...(Object.hasOwn(value, "expectedRequestRevision") ? { expectedRequestRevision: value.expectedRequestRevision } : {}),
  }
}

function invalidApprovalInput(): { ok: false; error: typeof invalidInputErrors[0] } {
  return { ok: false, error: invalidInputErrors[0] }
}

export function clearCodevalancheDesktopNativeApprovalsForTest(): void {
  const pending = pendingNativeApprovals()
  for (const request of pending.values()) {
    request.removeAbortListener()
    request.reject(new Error("native_approval_cleared"))
  }
  pending.clear()
}
