"use client"

/**
 * GOAL CONTROL: set, pause, resume, stop, complete — in one place (Lot 7A.1;
 * `set` added by lane L2-C, 2026-09-22, as the studio's only way to create a
 * goal since the typed `/goal` command was deleted in 0de444e14).
 *
 * These four lived in `AgentChatContainer` as closures over whatever locals
 * happened to be in scope. Each re-derived "a run is in flight", "this desktop
 * run may still be cancelled" and "this is a draft conversation" for itself,
 * and the pending-action flag was raised and lowered independently in each.
 * Nothing here talks to the network directly: the goal registry that owns the
 * goal list also owns the post, and hands it in.
 *
 * Deliberately not a hook. The container's locals reach it as readers so the
 * orchestration can be exercised without a DOM, and so the order of operations
 * (stop the run, cancel the desktop run, only then move the goal) is stated
 * once rather than three times.
 */

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioDisplayMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"

type GoalRecordLike = {
  id: string
  objective?: string
  runId?: string | null
  updatedAt: string
  controlRevision?: number
}

type GoalActionResultLike = {
  ok: boolean
  error?: string
  ambiguous?: boolean
  goals?: ReadonlyArray<{ id: string; status?: string; controlState?: string }>
}

export type AgentChatGoalScope = { workspaceId: string; conversationId: string; visitGeneration: number; operationId?: string }
type GoalControlAction = "pause" | "resume" | "stop"
export type AgentChatGoalControlTarget = {
  scope: AgentChatGoalScope
  goalId: string
  expectedControlRevision: number
  intentId: string
  runId: string | null
  desktopRunId: string | null
  action: GoalControlAction
  wasRunning: boolean
  couldCancel: boolean
  interruption: AgentChatGoalRunInterruption
}
export type AgentChatGoalControlProgress = {
  pendingOperationId: string | null
  retryIntent: AgentChatGoalControlTarget | null
  /** The registry's live visit and the latest admitted write for each target. */
  currentVisit?: AgentChatGoalScope
  writes?: Map<string, string>
  draft?: {
    scope: AgentChatGoalScope
    key: string
    creating?: Promise<string | null>
    conversationId?: string
    posting?: string
  }
}

/**
 * What the run-cancellation owner reports back (Lot D6, 18.1).
 *
 * Structurally the same union `agentChatDesktopRunCancel.ts` returns; stated
 * here so the controller keeps depending on a shape rather than on the hook.
 */
type AgentChatGoalRunCancelOutcome =
  | { readonly status: "not_required" }
  | { readonly status: "confirmed" }
  | { readonly status: "pending"; readonly error?: CodevalancheStudioDisplayMessage }
  | { readonly status: "failed"; readonly error?: CodevalancheStudioDisplayMessage }

/**
 * Whether the work under the goal was actually interrupted before the goal
 * moved.
 *
 *  - `not_required`: nothing was running.
 *  - `confirmed`: the run stopped, or its cancellation was accepted by the
 *    server and observed in the projection.
 *  - `pending`: the stop was requested but no confirmation was observed. The
 *    goal hold is still recorded — pause keeps meaning "no further
 *    continuations under this goal" — but the user is NOT told the run stopped.
 *  - `failed`: the cancellation was refused. The goal is not moved at all.
 */
type AgentChatGoalRunInterruption = "not_required" | "confirmed" | "pending" | "failed"

export type AgentChatGoalControlOutcome = {
  readonly ok: boolean
  readonly interruption: AgentChatGoalRunInterruption
  readonly result?: GoalActionResultLike | null
  readonly error?: string
}

/** Which goal action holds the pending flag. */
export type AgentChatGoalPendingAction = "set" | "complete" | "pause" | "resume" | "stop"

/**
 * Where a goal was set. `createdConversation` is true when the goal was set
 * from an empty draft and therefore on a conversation made for it.
 */
export type AgentChatGoalSetOutcome =
  | {
    readonly ok: true
    readonly conversationId: string
    readonly createdConversation: boolean
    /** Whether the "Goal: …" line went into a message box for the person to send. */
    readonly placedInComposer: boolean
  }
  | { readonly ok: false }

/** Studio bundle keys, looked up in the interface language when the toast is shown. */
const GOAL_SET_TOASTS = {
  set: {
    placed: "studio.goal.setInComposer",
    kept: "studio.goal.setComposerKept",
    unwired: "studio.goal.set",
  },
  change: {
    placed: "studio.goal.updatedInComposer",
    kept: "studio.goal.updatedComposerKept",
    unwired: "studio.goal.updated",
  },
} as const

/**
 * The goals route refuses a longer objective
 * (`objective: z.string().min(1).max(4000)`). Stated here rather than imported:
 * this module is also compiled standalone by the mounted goal harness.
 */
const AGENT_CHAT_GOAL_OBJECTIVE_MAX_LENGTH = 4000

export type AgentChatGoalControlDeps = {
  state: AgentChatGoalControlProgress
  captureScope: () => AgentChatGoalScope
  isScopeCurrent: (scope: AgentChatGoalScope) => boolean
  readActiveGoal: () => GoalRecordLike | null
  readConversationId: () => string
  /** The rendered chat slice's own flag: what the Stop button reacts to. */
  readIsRunningAgent: () => boolean
  /** Run activity across the transports: what a resume/complete must refuse against. */
  readIsRunActive: () => boolean
  readDesktopRunId: () => string | null
  readCanCancelDesktopRun: () => boolean
  hasBlockingExclusiveRun: () => boolean
  /**
   * The container's Stop. It returns a promise because Stop AWAITS the
   * authoritative cancellation and the queue pause; discarding it (the
   * container did, at :1989) let a goal transition overtake a Stop that had not
   * finished, and the pause toast then described a run still in flight.
   */
  stopActiveRun: (target: AgentChatGoalControlTarget) => void | Promise<void>
  /** The cancellation owner's typed verdict — never a bare `void` that hides a refusal. */
  cancelDesktopRun: (target: AgentChatGoalControlTarget) => Promise<AgentChatGoalRunCancelOutcome>
  setGoalActionPending: (value: AgentChatGoalPendingAction | null) => void
  setStudioFeedbackToast: (toast: { kind: "success"; message: string }) => void
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  focusComposer: (scope: AgentChatGoalScope) => void
  postGoalAction: (
    conversationId: string,
    action: Record<string, unknown>,
    scope: AgentChatGoalScope,
  ) => Promise<GoalActionResultLike>
  /**
   * Makes a real conversation for a goal set from an empty draft, and returns
   * its id — or reports its own refusal and returns null. Without it a goal
   * cannot be set from a draft.
   */
  createConversationForGoal?: (objective: string, idempotencyKey: string) => Promise<string | null>
  /** Opens the conversation `createConversationForGoal` made. */
  openConversation?: (conversationId: string) => void
  /**
   * Round 2: puts the visible "Goal: …" line in the message box of the
   * conversation the goal was saved on (seeding a conversation made for it),
   * never over text the person typed, never sending. Returns whether it did.
   */
  placeGoalInComposer?: (placement: {
    conversationId: string
    objective: string
    createdConversation: boolean
    previousObjective: string | null
  }) => boolean
}

const GOAL_CONTROL_REASONS = {
  pause: "Goal paused by user. Do not continue work under this goal until it is resumed.",
  resume: "Goal resumed by user.",
  stop: "Goal stopped by user. Current work must not continue until the goal is resumed.",
} as const

/** Studio bundle keys, looked up in the interface language when the toast is shown. */
const GOAL_CONTROL_TOASTS = {
  pause: "studio.goal.paused",
  resume: "studio.goal.resumed",
  stop: "studio.goal.stopped",
} as const

/**
 * What the goal transition may claim when the run it asked to interrupt never
 * confirmed it stopped. The hold is real — no further continuations run under
 * this goal — but the turn in flight is not known to have ended, and saying
 * "Goal paused" full stop is the claim 18.1 calls false.
 */
const GOAL_CONTROL_UNCONFIRMED_TOASTS = {
  pause: "studio.goal.pausedRunUnconfirmed",
  resume: "studio.goal.resumed",
  stop: "studio.goal.stoppedRunUnconfirmed",
} as const

const GOAL_CONTROL_STATES = { pause: "paused", resume: "running", stop: "stopped" } as const
const GOAL_CONTROL_ACTIONS = {
  pause: "pause_goal",
  resume: "resume_goal",
  stop: "stop_goal",
} as const

export function createAgentChatGoalControl(deps: AgentChatGoalControlDeps) {
  const owns = (operationId: string, scope: AgentChatGoalScope) =>
    deps.state.pendingOperationId === operationId && deps.isScopeCurrent(scope)
  const writeKey = (scope: AgentChatGoalScope) => JSON.stringify([
    scope.workspaceId, scope.conversationId,
    isDraftWorkspaceConversationId(scope.conversationId) ? scope.visitGeneration : null,
  ])
  // A visit owns the screen. A previously admitted write may also finish
  // after navigation, while the same authority still owns the workspace.
  const maySubmit = (operationId: string, scope: AgentChatGoalScope) => {
    if (owns(operationId, scope)) return true
    const current = deps.state.currentVisit ?? deps.captureScope()
    // The registry has already fenced the authority at render. The visible
    // chat key follows in an effect, so it cannot gate the previous write.
    if (!deps.state.currentVisit && !deps.isScopeCurrent(current)) return false
    return current.workspaceId === scope.workspaceId
      && current.visitGeneration !== scope.visitGeneration
      && deps.state.writes?.get(writeKey(scope)) === operationId
  }
  const begin = (action: AgentChatGoalPendingAction, scope: AgentChatGoalScope) => {
    const operationId = crypto.randomUUID()
    deps.state.writes ??= new Map()
    deps.state.writes.set(writeKey(scope), operationId)
    deps.state.pendingOperationId = operationId
    deps.setGoalActionPending(action)
    deps.setError(null)
    return operationId
  }
  const finish = (operationId: string, scope: AgentChatGoalScope) => {
    const key = writeKey(scope)
    if (deps.state.writes?.get(key) === operationId) deps.state.writes.delete(key)
    if (!owns(operationId, scope)) return
    deps.setGoalActionPending(null)
    deps.state.pendingOperationId = null
  }

  async function control(action: GoalControlAction): Promise<AgentChatGoalControlOutcome | null> {
    const scope = deps.captureScope()
    const goal = deps.readActiveGoal()
    if (!deps.isScopeCurrent(scope) || !goal || isDraftWorkspaceConversationId(scope.conversationId)) return null
    if (action === "resume" && (deps.readIsRunActive() || deps.hasBlockingExclusiveRun())) {
      deps.setError(createCodevalancheStudioMessage("studio.core.aRunIsAlreadyActiveWaitForItToFinishBeforeResumingThisGoal"))
      return { ok: false, interruption: "not_required" }
    }
    const retry = deps.state.retryIntent
    // Once a later state of the goal is on screen, the person asks about that one, not again.
    const retrying = retry?.action === action && retry.goalId === goal.id
      && retry.expectedControlRevision === (goal.controlRevision ?? 0) && deps.isScopeCurrent(retry.scope)
    const target: AgentChatGoalControlTarget = retrying ? retry : {
      scope, goalId: goal.id, expectedControlRevision: goal.controlRevision ?? 0,
      intentId: crypto.randomUUID(), action, runId: deps.readDesktopRunId() || goal.runId || null,
      desktopRunId: deps.readDesktopRunId(),
      wasRunning: deps.readIsRunningAgent(), couldCancel: deps.readCanCancelDesktopRun(), interruption: "not_required",
    }
    const operationId = begin(action, scope)
    let posted = false
    let interruption = target.interruption
    try {
      if (!retrying && action !== "resume") {
        if (target.wasRunning) await deps.stopActiveRun({ ...target, scope: { ...scope, operationId } })
        // Run readers and cancellation belong to the visible visit only.
        const visible = owns(operationId, scope)
        const currentRunId = visible ? deps.readDesktopRunId() || deps.readActiveGoal()?.runId || null : null
        if (!visible) interruption = "pending"
        else if (target.couldCancel && currentRunId === target.runId) {
          const cancelled = await deps.cancelDesktopRun({ ...target, scope: { ...scope, operationId } })
          interruption = cancelled.status
          if (cancelled.status === "failed") {
            if (owns(operationId, scope) && cancelled.error) deps.setError(cancelled.error)
            return { ok: false, interruption }
          }
        } else if ((target.wasRunning && currentRunId !== target.runId) || deps.readIsRunActive()) {
          // Something still works here and nothing confirmed its end: never say it stopped.
          interruption = "pending"
        }
      }
      if (!maySubmit(operationId, scope)) return { ok: false, interruption }
      posted = true
      const result = await deps.postGoalAction(target.scope.conversationId, {
        action: GOAL_CONTROL_ACTIONS[action], goalId: target.goalId,
        expectedControlRevision: target.expectedControlRevision, intentId: target.intentId,
        reason: GOAL_CONTROL_REASONS[action], runId: target.runId || undefined,
      }, { ...target.scope, operationId })
      if (!owns(operationId, scope)) return { ok: result.ok, interruption, result }
      deps.state.retryIntent = result.ambiguous ? { ...target, interruption } : null
      if (!result.ok) return { ok: false, interruption, result }
      // The server answers a repeated request with the goal as it is now: another action may have come after it.
      const current = result.goals?.find(row => row.id === target.goalId)
      if (current && ((current.status ?? "active") !== "active"
          || (current.controlState ?? GOAL_CONTROL_STATES[action]) !== GOAL_CONTROL_STATES[action])) {
        deps.setError(createCodevalancheStudioMessage("studio.core.goalControlChanged"))
        return { ok: false, interruption, result }
      }
      deps.setStudioFeedbackToast({ kind: "success", message: studioT(interruption === "pending"
        ? GOAL_CONTROL_UNCONFIRMED_TOASTS[action] : GOAL_CONTROL_TOASTS[action]) })
      if (action === "resume") deps.focusComposer(scope)
      return { ok: true, interruption, result }
    } catch (error) {
      if (owns(operationId, scope)) {
        if (posted) deps.state.retryIntent = { ...target, interruption }
        deps.setError(error instanceof Error ? error.message : studioT("studio.goal.updateFailed"))
      }
      return { ok: false, interruption: posted ? interruption : "failed" }
    } finally {
      finish(operationId, scope)
    }
  }

  /**
   * Set this conversation's goal, or replace the active goal's objective (the
   * server keeps one active goal per conversation and a second `set_goal`
   * starts it over). The goal lands through the registry, so the card renders
   * the server's own snapshot. From an empty draft a conversation is made for
   * the goal first and opened once the goal is on it; the draft adopts nothing.
   * Once saved, the goal is offered to the person as a visible "Goal: …" line
   * in the message box (`placeGoalInComposer`); they send it themselves.
   *
   * Refused while a run is in flight: that run was started under whatever goal
   * held when it began, and re-aiming the goal under it would credit its work
   * to an objective it never had.
   */
  async function setGoal(objectiveInput: string): Promise<AgentChatGoalSetOutcome> {
    const scope = deps.captureScope()
    if (!deps.isScopeCurrent(scope)) return { ok: false }
    const objective = typeof objectiveInput === "string" ? objectiveInput.trim() : ""
    if (!objective) {
      deps.setError(createCodevalancheStudioMessage("studio.goal.objectiveRequired"))
      return { ok: false }
    }
    if (objective.length > AGENT_CHAT_GOAL_OBJECTIVE_MAX_LENGTH) {
      deps.setError(createCodevalancheStudioMessage("studio.goal.objectiveTooLong"))
      return { ok: false }
    }
    if (deps.readIsRunActive() || deps.hasBlockingExclusiveRun()) {
      deps.setError(createCodevalancheStudioMessage("studio.goal.waitForRunBeforeChangingGoal"))
      return { ok: false }
    }
    const fromDraft = isDraftWorkspaceConversationId(scope.conversationId)
    if (fromDraft && !deps.createConversationForGoal) {
      deps.setError(createCodevalancheStudioMessage("studio.goal.openConversationFirst"))
      return { ok: false }
    }
    if (fromDraft) {
      // The registry keeps this visit's intent across renders. Identical
      // titles in independent visits never share an idempotency key.
      const prior = deps.state.draft
      if (!prior || !deps.isScopeCurrent(prior.scope)) {
        deps.state.draft = { scope, key: crypto.randomUUID() }
      } else if (prior.posting === objective) {
        return { ok: false }
      }
    }
    const draft = fromDraft ? deps.state.draft : undefined
    const replacedGoal = fromDraft ? null : deps.readActiveGoal()
    const replacing = replacedGoal !== null
    const previousObjective = typeof replacedGoal?.objective === "string" ? replacedGoal.objective : null
    const operationId = begin("set", scope)
    try {
      let conversationId = scope.conversationId
      if (draft) {
        if (!draft.conversationId) {
          draft.creating ??= deps.createConversationForGoal!(objective, draft.key)
          const created = await draft.creating
          if (!created || !maySubmit(operationId, scope)) return { ok: false }
          draft.conversationId = created
        }
        conversationId = draft.conversationId
        draft.posting = objective
      }
      const result = await deps.postGoalAction(
        conversationId,
        { action: "set_goal", objective, ...(replacedGoal ? {
          goalId: replacedGoal.id, expectedControlRevision: replacedGoal.controlRevision ?? 0,
        } : {}) },
        { ...scope, conversationId, operationId },
      )
      // A stale callback also owns the submit handler's decision to clear the
      // command. It must not report success for a visit that no longer owns it.
      if (!owns(operationId, scope)) return { ok: false }
      if (!result.ok) {
        // The registry reports a refusal for the conversation on screen. A
        // conversation made a moment ago is not on screen yet, so its refusal
        // would otherwise vanish.
        if (fromDraft && owns(operationId, scope)) {
          if (result.ambiguous) deps.setError(createCodevalancheStudioMessage("studio.core.goalControlUnconfirmed"))
          else if (result.error === "goal_control_conflict") {
            deps.setError(createCodevalancheStudioMessage("studio.core.goalControlChanged"))
            deps.openConversation?.(conversationId)
          } else deps.setError(result.error || createCodevalancheStudioMessage("studio.goal.notSaved"))
        }
        return { ok: false }
      }
      let placedInComposer = false
      if (owns(operationId, scope)) {
        // The line goes in BEFORE the conversation opens or the composer takes
        // focus: a conversation made for the goal must open with it already in
        // its message box. A placement that fails leaves the goal set.
        const placement = deps.placeGoalInComposer
        if (placement) {
          try {
            placedInComposer = placement({ conversationId, objective, createdConversation: fromDraft, previousObjective })
          } catch {
            placedInComposer = false
          }
        }
        const toasts = GOAL_SET_TOASTS[replacing ? "change" : "set"]
        deps.setStudioFeedbackToast({
          kind: "success",
          message: studioT(!placement ? toasts.unwired : placedInComposer ? toasts.placed : toasts.kept),
        })
        if (fromDraft) deps.openConversation?.(conversationId)
        else deps.focusComposer(scope)
      }
      if (draft && deps.state.draft === draft) deps.state.draft = undefined
      return { ok: true, conversationId, createdConversation: fromDraft, placedInComposer }
    } catch (error) {
      if (owns(operationId, scope)) {
        deps.setError(error instanceof Error ? error.message : createCodevalancheStudioMessage("studio.goal.notSaved"))
      }
      return { ok: false }
    } finally {
      if (draft && owns(operationId, scope)) {
        draft.creating = undefined
        draft.posting = undefined
      }
      finish(operationId, scope)
    }
  }

  return {
    setGoal,
    setActiveGoalControlState: control,
    pauseActiveGoal: () => control("pause"),
    resumeActiveGoal: () => control("resume"),
    stopActiveGoal: () => control("stop"),
    async completeActiveGoal(): Promise<boolean> {
      const scope = deps.captureScope()
      const activeGoal = deps.readActiveGoal()
      if (!deps.isScopeCurrent(scope) || !activeGoal || isDraftWorkspaceConversationId(scope.conversationId)) return false
      if (deps.readIsRunActive()) {
        deps.setError(createCodevalancheStudioMessage("studio.core.stopTheActiveRunBeforeMarkingThisGoalComplete"))
        return false
      }
      const operationId = begin("complete", scope)
      try {
        const result = await deps.postGoalAction(scope.conversationId, {
          action: "complete_goal", goalId: activeGoal.id, expectedUpdatedAt: activeGoal.updatedAt,
          objectiveAchieved: true, noRequiredWorkRemaining: true, evidenceReviewed: true,
          summary: "Marked complete by an authenticated user after reviewing the available goal evidence and confirming that no required work remains.",
        }, { ...scope, operationId })
        if (!result.ok || !owns(operationId, scope)) return false
        deps.setStudioFeedbackToast({ kind: "success", message: studioT("studio.goal.markedComplete") })
        return true
      } catch (error) {
        if (owns(operationId, scope)) deps.setError(error instanceof Error ? error.message : studioT("studio.goal.markCompleteFailed"))
        return false
      } finally { finish(operationId, scope) }
    },
  }
}
