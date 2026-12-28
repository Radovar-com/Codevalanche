import type { CodevalancheWorkspaceAgentLoopRun } from "../workspaceSchemas.ts"
import type { CodevalancheWorkspaceAiBudgetReport } from "../workspaceAiBudget.ts"
import type { CodevalancheRuntimeTruthMode } from "../../../agent/codevalancheAgentRuntimeTruth.ts"
import type { CodevalancheSubscriptionQuotaCheckpointProjection } from "../../../ai/subscriptionQuota.ts"
import type { CodevalancheStudioAgentLoopPermissionRequiredRequest } from "../studioAgentLoopPermission.ts"

type CodevalancheAgentLoopAssistantMessageSource = "provider" | "cache" | "system"

export type CodevalancheAgentLoopStreamEvent =
  | {
    type: "session_started"
    data: {
      workspaceId: string
      truthMode?: CodevalancheRuntimeTruthMode
      driverRunId?: string
      conversationId?: string
    }
  }
  | { type: "intent_parsed"; data: { mode: string; status: string } }
  | {
    /** The loop declared its plan for this run (write/plan modes; also replayed from run.plan). */
    type: "plan_ready"
    data: { objective: string; planSteps: string[]; mode: string; riskLevel?: string }
  }
  | { type: "tool_completed"; data: { toolName: string; status: string; summary: string; changedPaths: string[] } }
  | { type: "operation_applied"; data: { changedPaths: string[]; toolName: string } }
  | { type: "file_updated"; data: { path: string } }
  | { type: "preview_rerendered"; data: { status: string; summary: string } }
  | { type: "assistant_delta"; data: { text: string; messageId: string } }
  | {
    type: "assistant_message"
    data: {
      text: string
      runId?: string
      /** Stable across live delivery and replay of the authoritative journal. */
      messageId?: string
      /** Legacy journal entries omit this field; new route emissions always set it. */
      source?: CodevalancheAgentLoopAssistantMessageSource
    }
  }
  | { type: "final_result"; data: { run: CodevalancheWorkspaceAgentLoopRun; workspaceRevision?: string } }
  | { type: "subscription_quota_paused"; data: CodevalancheSubscriptionQuotaCheckpointProjection & { message: string; httpStatus: 202 } }
  | {
      type: "error"
      data: {
        message: string
        status?: number
        code?: string
        budgetReport?: CodevalancheWorkspaceAiBudgetReport
        permissionRequired?: CodevalancheStudioAgentLoopPermissionRequiredRequest
      }
    }
