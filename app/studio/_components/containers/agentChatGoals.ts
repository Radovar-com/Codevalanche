"use client"

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  type CodevalancheGoalRecord,
} from "@/lib/agent/codevalancheAgentRuntimeContracts.ts"
import { chatReplyPolicy, confirmsGoalCompletion, confirmsGoalControl, readGoalReply } from "../../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export type AgentChatGoalsApiResult = {
  failure?: "invalid" | "refused" | "unavailable" | "transport"
  ok: boolean
  goals: CodevalancheGoalRecord[]
  activeGoal: CodevalancheGoalRecord | null
  goal?: CodevalancheGoalRecord
  error?: string
  /** Only a read may contribute verified neighbors after a damaged reply. */
  partial?: boolean
  /** Transport/5xx/invalid success may have committed; retry the same intent. */
  ambiguous?: boolean
  /** Refused (409) because the goal is no longer the one the person saw. */
  conflict?: boolean
}

export async function fetchAgentChatConversationGoals(input: {
  workspaceId: string
  conversationId: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<AgentChatGoalsApiResult> {
  const fetchImpl = input.fetchImpl || codevalancheRouteFetch
  try {
    const response = await fetchImpl(buildAgentChatGoalsApiPath(input), {
      cache: "no-store",
      signal: input.signal,
    })
    return await normalizeAgentChatGoalsApiResult(response, input)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "native_request_timeout") {
      return { ok: false, failure: "transport", goals: [], activeGoal: null, error: studioT("studio.goal.loadFailed") }
    }
    throw error
  }
}

export async function postAgentChatConversationGoalAction(input: {
  workspaceId: string
  conversationId: string
  action:
    | { action: "set_goal"; objective: string; goalId?: string; expectedControlRevision?: number }
    | { action: "attach_run"; goalId?: string | null; runId: string }
    | { action: "refresh_evidence"; runId?: string | null }
    | {
        action: "complete_goal"
        goalId: string
        expectedUpdatedAt: string
        objectiveAchieved: true
        noRequiredWorkRemaining: true
        evidenceReviewed: true
        summary: string
      }
    | {
        action: "pause_goal" | "resume_goal" | "stop_goal"
        goalId: string
        expectedControlRevision: number
        intentId: string
        reason?: string | null
        runId?: string | null
      }
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<AgentChatGoalsApiResult> {
  const fetchImpl = input.fetchImpl || codevalancheRouteFetch
  const response = await fetchImpl(buildAgentChatGoalsApiPath(input), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input.action),
    signal: input.signal,
  })
  const result = await normalizeAgentChatGoalsApiResult(response, input, input.action.action)
  const { action } = input
  if (result.ok && (action.action === "complete_goal" || action.action === "pause_goal" ||
      action.action === "resume_goal" || action.action === "stop_goal")) {
    const target = result.goals.find(row => row.id === action.goalId)
    if (!target || (action.action === "complete_goal" ? !confirmsGoalCompletion(target, action) : !confirmsGoalControl(target, action))) {
      return { ok: false, failure: "invalid", goals: [], activeGoal: null, ambiguous: true }
    }
  }
  if (result.ok && action.action === "set_goal") {
    const confirmed = (goal: CodevalancheGoalRecord | null | undefined) => Boolean(goal
      && goal.workspaceId === input.workspaceId
      && goal.conversationId === input.conversationId
      && goal.status === "active" && goal.controlState === "running"
      && goal.id && goal.id === (action.goalId ?? result.goal?.id)
      && goal.controlRevision === (action.expectedControlRevision ?? 0) + 1
      && goal.objective === action.objective)
    // Only the exact committed snapshot may be placed in the composer.
    if (!confirmed(result.goal) || !confirmed(result.activeGoal)
        || !Array.isArray(result.goals) || !confirmed(result.goals.find(g => g?.status === "active"))) {
      return { ok: false, failure: "invalid", goals: [], activeGoal: null, ambiguous: true }
    }
  }
  return result
}

export function isAgentChatGoalRunnable(goal: CodevalancheGoalRecord | null | undefined): goal is CodevalancheGoalRecord {
  return Boolean(goal && goal.status === "active" && goal.controlState !== "paused" && goal.controlState !== "stopped")
}

function buildAgentChatGoalsApiPath(input: { workspaceId: string; conversationId: string }) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/goals", input.workspaceId, input.conversationId)
}

async function normalizeAgentChatGoalsApiResult(response: Response, target: { workspaceId: string; conversationId: string },
  action?: string): Promise<AgentChatGoalsApiResult> {
  const result = readGoalReply(response.ok, await response.json().catch(() => null), target, action, response.status)
  if (result.ok) return result
  return {
    ...result,
    error: result.error === chatReplyPolicy.capacityReached
      ? studioT("studio.goal.capacityReached")
      : result.error === chatReplyPolicy.ledgerInvalid
      ? studioT("studio.goal.loadFailed")
      : result.error || studioT("studio.goal.apiFailed", { status: response.status }),
    ambiguous: response.status >= 500 || response.ok,
    conflict: response.status === chatReplyPolicy.conflict,
  }
}
