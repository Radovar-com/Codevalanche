import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentLoopStep,
} from "../workspaceSchemas.ts"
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

/**
 * Production register of resume refusal reasons. A resume request past the
 * server's retained bound is refused with one of exactly these reasons and is
 * never silently converted into a from-zero replay. Tests read this register
 * instead of enumerating spellings.
 */
const CODEVALANCHE_AGENT_LOOP_RESUME_REFUSAL_REASONS = [
  "resume_expired",
  "resume_ahead",
  "resume_epoch_mismatch",
  "resume_unavailable",
  "resume_cursor_conflict",
  "resume_cursor_invalid",
] as const

type CodevalancheAgentLoopResumeRefusalReason =
  typeof CODEVALANCHE_AGENT_LOOP_RESUME_REFUSAL_REASONS[number]

/**
 * Wire-only terminal frame for a refused resume. It is never persisted to the
 * driver journal (the journal record validator does not admit it) and never
 * downgraded into a silent restart.
 */
type CodevalancheAgentLoopResumeRefusedWireEvent = {
  type: "resume_refused"
  data: {
    reason: CodevalancheAgentLoopResumeRefusalReason
    message: string
    requestedSeq?: number
    head?: number
    earliestAvailableSeq?: number
  }
}

export type CodevalancheAgentLoopWireEvent =
  | CodevalancheAgentLoopStreamEvent
  | CodevalancheAgentLoopResumeRefusedWireEvent

/**
 * A resume cursor is the pair (runEpoch, seq) serialised "<runEpoch>:<seq>".
 * It is minted by the server, carried on the SSE `id:` line, and echoed back
 * by the client as `Last-Event-ID`. The client never fabricates one.
 */
export type CodevalancheAgentLoopResumeCursor = {
  runEpoch: string
  seq: number
}

const CODEVALANCHE_AGENT_LOOP_RESUME_CURSOR_RE = /^([0-9a-f]{16}):([1-9][0-9]{0,14})$/

export function formatCodevalancheAgentLoopResumeCursor(cursor: CodevalancheAgentLoopResumeCursor) {
  return `${cursor.runEpoch}:${cursor.seq}`
}

export function parseCodevalancheAgentLoopResumeCursor(
  value: string,
): CodevalancheAgentLoopResumeCursor | null {
  const match = CODEVALANCHE_AGENT_LOOP_RESUME_CURSOR_RE.exec(value)
  if (!match) return null
  const seq = Number(match[2])
  if (!Number.isSafeInteger(seq) || seq < 1) return null
  return { runEpoch: match[1], seq }
}

/**
 * Encodes one SSE frame. When a resume cursor is supplied it rides the SSE
 * `id:` line so a standards-compliant client can echo it back as
 * `Last-Event-ID` without the payload schema carrying transport state.
 */
export function encodeCodevalancheAgentLoopSseEvent(event: CodevalancheAgentLoopWireEvent, cursor?: string) {
  const idLine = cursor ? `id: ${cursor}\n` : ""
  return `${idLine}event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`
}

export function buildCodevalancheAgentLoopStepStreamEvents(
  step: CodevalancheWorkspaceAgentLoopStep,
): CodevalancheAgentLoopStreamEvent[] {
  const events: CodevalancheAgentLoopStreamEvent[] = [{
    type: "tool_completed",
    data: {
      toolName: step.toolName,
      status: step.status,
      summary: step.summary,
      changedPaths: step.changedPaths,
    },
  }]

  if (isWriteStep(step.toolName) && step.changedPaths.length > 0) {
    events.push({
      type: "operation_applied",
      data: { changedPaths: step.changedPaths, toolName: step.toolName },
    })
    for (const path of step.changedPaths) {
      events.push({ type: "file_updated", data: { path } })
    }
  }

  if (step.toolName === "run_preview") {
    events.push({
      type: "preview_rerendered",
      data: {
        status: step.status,
        summary: step.summary,
      },
    })
  }

  return events
}

function isWriteStep(toolName: string) {
  return toolName === "apply_operations" ||
    toolName === "write_file" ||
    toolName === "edit_file"
}

/**
 * Project a run's declared plan into the `plan_ready` stream event. Only write and
 * plan modes carry a real multi-step plan a user should see; chat/evaluate runs use
 * placeholder plan text and stay silent so the HUD never renders a fabricated plan.
 */
export function buildCodevalancheAgentLoopPlanReadyEvent(
  plan: CodevalancheWorkspaceAgentLoopRun["plan"] | null | undefined,
): CodevalancheAgentLoopStreamEvent | null {
  if (!plan || plan.planSteps.length === 0) return null
  if (plan.mode !== "write" && plan.mode !== "plan") return null
  return {
    type: "plan_ready",
    data: {
      objective: plan.objective,
      planSteps: [...plan.planSteps],
      mode: plan.mode,
      riskLevel: plan.riskLevel,
    },
  }
}
