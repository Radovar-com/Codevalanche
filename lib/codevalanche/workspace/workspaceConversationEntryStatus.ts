/**
 * Status mapping for Codevalanche workspace conversation entries. Pure functions,
 * extracted from workspaceConversation.ts so the projection module stays under
 * the per-file ratchet and so the persisted-message verdict resolver can be
 * unit-tested directly.
 */

import type { CodevalancheWorkspaceConversationEntry } from "./workspaceSchemas.ts"

export type CodevalancheWorkspaceAgentLoopRunStatus =
  | "completed"
  | "completed_with_warnings"
  | "failed"
  | "cancelled"

export type CodevalancheWorkspaceClaimVerdictForStatus =
  | "verified"
  | "unverified"
  | "unknown"
  | "failed"
  | "partial"
  | null
  | undefined

type CodevalancheWorkspaceConversationEntryStatus = CodevalancheWorkspaceConversationEntry["status"]

export function mapLoopStatus(
  status: CodevalancheWorkspaceAgentLoopRunStatus,
  claimVerdict?: CodevalancheWorkspaceClaimVerdictForStatus,
): CodevalancheWorkspaceConversationEntryStatus {
  if (claimVerdict === "verified") {
    return "success"
  }
  if (status === "failed" || status === "cancelled" || claimVerdict === "failed") {
    return "blocked"
  }
  if (claimVerdict === "partial" || claimVerdict === "unknown" || status === "completed_with_warnings") return "warning"
  return "warning"
}

export function mapReadinessStatus(
  status: "pass" | "warn" | "blocked",
): CodevalancheWorkspaceConversationEntryStatus {
  if (status === "pass") {
    return "success"
  }
  if (status === "blocked") {
    return "blocked"
  }
  return "warning"
}

/**
 * A8: a persisted assistant message keeps its run verdict even after the run is
 * evicted from the bounded (60-run) agent-loop history. Prefer the live run
 * status when the run is still in history; otherwise fall back to the verdict
 * stamped on the message at persist time; otherwise neutral.
 */
export function resolvePersistedConversationMessageStatus(
  run: { status: CodevalancheWorkspaceAgentLoopRunStatus; claimVerdict?: { verdict: Exclude<CodevalancheWorkspaceClaimVerdictForStatus, null | undefined> } | null } | null | undefined,
  persistedRunStatus: CodevalancheWorkspaceAgentLoopRunStatus | null | undefined,
  persistedRunId?: string | null,
): CodevalancheWorkspaceConversationEntryStatus {
  if (run) {
    return mapLoopStatus(run.status, run.claimVerdict?.verdict)
  }
  if (persistedRunStatus) {
    if (persistedRunStatus === "completed" && persistedRunId?.startsWith("quick_chat_text_")) {
      return "success"
    }
    return mapLoopStatus(persistedRunStatus)
  }
  return "neutral"
}
