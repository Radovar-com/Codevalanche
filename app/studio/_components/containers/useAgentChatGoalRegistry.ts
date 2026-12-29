"use client"

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useRef, useState } from "react"
import { useNowMs } from "@/hooks/useNowMs"
import type { CodevalancheGoalRecord } from "@/lib/agent/codevalancheAgentRuntimeContracts.ts"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { createCodevalancheStudioMessage, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { buildStudioChatConversationKey } from "./studioConversationChatState"
import { fetchAgentChatConversationGoals, isAgentChatGoalRunnable, postAgentChatConversationGoalAction, type AgentChatGoalsApiResult } from "./agentChatGoals"
import { mergeAgentChatGoalSnapshots } from "./agentChatGoalSnapshots"
import type { AgentChatGoalControlProgress, AgentChatGoalScope } from "./agentChatGoalControl"

export type AgentChatGoalActionPending = "set" | "complete" | "pause" | "resume" | "stop" | null

type UseAgentChatGoalRegistryInput = {
  workspaceId: string
  conversationId: string
  authorityIdentity: string
  activeConversationKeyRef: { current: string }
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}
const CONTROL_CONFLICTS = new Set(["goal_control_conflict", "goal_control_intent_conflict", "goal_control_target_not_active"])

export function useAgentChatGoalRegistry(input: UseAgentChatGoalRegistryInput) {
  const key = JSON.stringify([input.authorityIdentity, input.workspaceId, input.conversationId])
  const authority = JSON.stringify([input.authorityIdentity, input.workspaceId])
  const owner = useRef({ key, authority, generation: 0, mounted: true })
  const goalControlStateRef = useRef<AgentChatGoalControlProgress>({ pendingOperationId: null, retryIntent: null })
  if (owner.current.key !== key) {
    if (owner.current.authority !== authority) goalControlStateRef.current.writes?.clear()
    owner.current = { key, authority, generation: owner.current.generation + 1, mounted: true }
    goalControlStateRef.current.pendingOperationId = null
    goalControlStateRef.current.retryIntent = null
    goalControlStateRef.current.draft = undefined
  }
  // A callback belongs to the visit that rendered it. Reading the live owner
  // here would let an old A callback borrow the generation of a later A visit.
  const visitOwner = owner.current
  const captureGoalScope = (): AgentChatGoalScope => ({
    workspaceId: input.workspaceId, conversationId: input.conversationId, visitGeneration: visitOwner.generation,
  })
  goalControlStateRef.current.currentVisit = captureGoalScope()
  const isGoalScopeCurrent = (scope: AgentChatGoalScope) => owner.current.mounted
    && owner.current.key === JSON.stringify([input.authorityIdentity, scope.workspaceId, scope.conversationId])
    && owner.current.generation === scope.visitGeneration
    && input.activeConversationKeyRef.current === buildStudioChatConversationKey(scope.workspaceId, scope.conversationId)
    && (!scope.operationId || goalControlStateRef.current.pendingOperationId === scope.operationId)
  type View = { generation: number; key: string; goals: CodevalancheGoalRecord[]; visible: boolean; pending: AgentChatGoalActionPending }
  const [view, setView] = useState<View>({ generation: -1, key: "", goals: [], visible: false, pending: null })
  const currentView = view.key === key && view.generation === owner.current.generation
    ? view : { generation: owner.current.generation, key, goals: [], visible: false, pending: null }
  const conversationGoals = currentView.goals
  const activeGoal = conversationGoals.find(goal => goal.status === "active") || null
  const runnableActiveGoal = isAgentChatGoalRunnable(activeGoal) ? activeGoal : null
  const goalClockRunning = Boolean(activeGoal && activeGoal.status === "active"
    && activeGoal.controlState !== "paused" && activeGoal.controlState !== "stopped")
  const goalNowMs = useNowMs(1000, { enabled: goalClockRunning })

  function update(scope: AgentChatGoalScope, change: (previous: View) => View) {
    if (!isGoalScopeCurrent(scope)) return
    setView(previous => {
      // Ownership was checked when enqueueing. Releasing that operation may
      // precede React applying its accepted update; only a visit change can
      // invalidate the queued update now. Later accepted updates retain order.
      if (!isGoalScopeCurrent({ ...scope, operationId: undefined })) return previous
      const base = previous.key === key && previous.generation === scope.visitGeneration
        ? previous : { key, generation: scope.visitGeneration, goals: [], visible: false, pending: null }
      return change(base)
    })
  }
  function apply(scope: AgentChatGoalScope, result: AgentChatGoalsApiResult, showList?: boolean) {
    update(scope, previous => ({ ...previous, goals: mergeAgentChatGoalSnapshots({
      current: previous.goals,
      incoming: result.goals.filter(goal => goal.workspaceId === scope.workspaceId),
      conversationId: scope.conversationId,
    }), ...(showList === undefined ? {} : { visible: showList }) }))
  }
  async function refreshConversationGoals(options: {
    conversationId?: string; showList?: boolean; signal?: AbortSignal; scope?: AgentChatGoalScope
  } = {}): Promise<AgentChatGoalsApiResult> {
    const scope = options.scope ?? { ...captureGoalScope(), conversationId: options.conversationId || input.conversationId }
    if (isDraftWorkspaceConversationId(scope.conversationId)) {
      update(scope, previous => ({ ...previous, goals: [], visible: options.showList ?? false }))
      return { ok: true, goals: [], activeGoal: null }
    }
    try {
      const result = await fetchAgentChatConversationGoals({ ...scope, signal: options.signal })
      if (!isGoalScopeCurrent(scope) || options.signal?.aborted) return result
      if (result.ok || result.partial) apply(scope, result, options.showList)
      if (!result.ok) input.setError(result.error || studioT("studio.goal.loadFailed"))
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : studioT("studio.goal.loadFailed")
      if (isGoalScopeCurrent(scope) && !options.signal?.aborted) input.setError(message)
      return { ok: false, goals: [], activeGoal: null, error: message }
    }
  }
  async function postGoalActionForConversation(
    conversationId: string,
    action: Parameters<typeof postAgentChatConversationGoalAction>[0]["action"],
    initiatingScope?: AgentChatGoalScope,
  ): Promise<AgentChatGoalsApiResult> {
    const scope = initiatingScope ?? { ...captureGoalScope(), conversationId }
    let result: AgentChatGoalsApiResult
    try {
      result = await postAgentChatConversationGoalAction({ workspaceId: scope.workspaceId, conversationId: scope.conversationId, action })
    } catch (error) {
      result = { ok: false, goals: [], activeGoal: null, ambiguous: true,
        error: error instanceof Error ? error.message : studioT("studio.goal.updateFailed") }
    }
    if (!isGoalScopeCurrent(scope)) {
      // A → B → A may have read the goal before this older hold landed. Let the
      // new visit read its own state; never publish the earlier visit's answer.
      const state = goalControlStateRef.current
      const current = state.currentVisit
      if ((action.action === "pause_goal" || action.action === "stop_goal")
        && scope.operationId && state.writes && [...state.writes.values()].includes(scope.operationId)
        && current && current.conversationId === scope.conversationId && current.workspaceId === scope.workspaceId
        && current.visitGeneration !== scope.visitGeneration && isGoalScopeCurrent(current)) {
        void refreshConversationGoals({ scope: current })
      }
      return result
    }
    if (result.ok) apply(scope, result)
    else if (CONTROL_CONFLICTS.has(result.error || "") || action.action === "complete_goal" && result.conflict) {
      // Conflict replies carry no snapshot. Refresh the same operation/visit,
      // never whichever conversation happens to be selected when this settles.
      await refreshConversationGoals({ scope })
      if (isGoalScopeCurrent(scope)) input.setError(createCodevalancheStudioMessage("studio.core.goalControlChanged"))
    } else input.setError(result.ambiguous
      ? createCodevalancheStudioMessage("studio.core.goalControlUnconfirmed")
      : result.error === "goal_control_invalid"
        ? createCodevalancheStudioMessage("studio.core.goalControlInvalid")
        : result.error || studioT("studio.goal.updateFailed"))
    return result
  }

  useEffect(() => {
    visitOwner.mounted = true
    const controller = new AbortController()
    const scope = captureGoalScope()
    void refreshConversationGoals({ scope, signal: controller.signal })
    return () => {
      controller.abort()
      // Cleanup for the previous key runs after the next visit has rendered.
      // Retire only its own owner; StrictMode setup can reactivate that same
      // visit while the aborted initial fetch remains fenced by its signal.
      visitOwner.mounted = false
      if (owner.current === visitOwner) {
        goalControlStateRef.current.writes?.clear()
        goalControlStateRef.current.pendingOperationId = null
        goalControlStateRef.current.retryIntent = null
        goalControlStateRef.current.draft = undefined
      }
    }
  }, [key])

  return {
    conversationGoals, activeGoal, runnableActiveGoal,
    resolveRunnableActiveGoalForRun: (override?: CodevalancheGoalRecord | null) => isAgentChatGoalRunnable(override) ? override : runnableActiveGoal,
    goalListVisible: currentView.visible,
    setGoalListVisible: (visible: boolean) => update(captureGoalScope(), previous => ({ ...previous, visible })),
    goalActionPending: currentView.pending,
    setGoalActionPending: (pending: AgentChatGoalActionPending) => update(captureGoalScope(), previous => ({ ...previous, pending })),
    goalControlState: goalControlStateRef.current, captureGoalScope, isGoalScopeCurrent,
    goalNowMs, refreshConversationGoals, postGoalActionForConversation,
  }
}
