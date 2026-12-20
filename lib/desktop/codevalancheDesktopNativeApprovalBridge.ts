import type { AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"

export type CodevalancheDesktopNativeApprovalDecision = "allow_once" | "allow_session" | "deny"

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

export type CodevalancheDesktopNativeApprovalScope =
  | "fs.write"
  | "remote.execute"
  | "terminal.exec"
  | "network"
  | "plugin.execute"

export type CodevalancheDesktopNativeApprovalGrant = AgentMessageRequests["runs.approve"]["grant"]

export type CodevalancheDesktopNativeApprovalDecisionInput = Readonly<{
  approvalId: string
  scope: CodevalancheDesktopNativeApprovalScope
  grant: CodevalancheDesktopNativeApprovalGrant
  decision: CodevalancheDesktopNativeApprovalDecision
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
): { ok: true } & CodevalancheDesktopNativeApprovalDecisionInput | { ok: false; error: "native_approval_input_invalid" } {
  if (!isRecord(value)) return invalidApprovalInput()
  const approvalId = typeof value.approvalId === "string" ? value.approvalId : ""
  const scope = value.scope
  const grant = value.grant
  if (
    !approvalId
    || approvalId.length > 512
    || approvalId !== approvalId.trim()
    // Refusing control characters in an approval id is the guard's purpose; the
    // rule assumes a control character in a pattern is an accident.
    // eslint-disable-next-line no-control-regex
    || /[\u0000-\u001f\u007f]/u.test(approvalId)
    || !isCodevalancheDesktopNativeApprovalScope(scope)
    || (grant !== "auto" && grant !== "batch" && grant !== "deny")
  ) {
    return invalidApprovalInput()
  }
  return {
    ok: true,
    approvalId,
    scope,
    grant,
    decision: grant === "deny" ? "deny" : grant === "batch" ? "allow_session" : "allow_once",
  }
}

function isCodevalancheDesktopNativeApprovalScope(value: unknown): value is CodevalancheDesktopNativeApprovalScope {
  return value === "fs.write"
    || value === "remote.execute"
    || value === "terminal.exec"
    || value === "network"
    || value === "plugin.execute"
}

function invalidApprovalInput(): { ok: false; error: "native_approval_input_invalid" } {
  return { ok: false, error: "native_approval_input_invalid" }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function clearCodevalancheDesktopNativeApprovalsForTest(): void {
  const pending = pendingNativeApprovals()
  for (const request of pending.values()) {
    request.removeAbortListener()
    request.reject(new Error("native_approval_cleared"))
  }
  pending.clear()
}
