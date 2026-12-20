type CodevalancheStudioComposerBannerKind =
  | "usage-warning"
  | "run-hud"
  | "goal"
  | "tasks"
  | "mode-unavailable"
  | "approval"
  | "queue"

export type CodevalancheStudioComposerBannerItem = Readonly<{
  kind: CodevalancheStudioComposerBannerKind
  group: "status" | "operational"
  connectedAbove: boolean
}>

export function buildCodevalancheStudioComposerBannerStack(input: {
  hasActiveGoal: boolean
  hasPendingApproval: boolean
  queuedPromptCount: number
  /** The selected permission mode cannot run here, so the composer must explain itself. */
  hasUnavailableMode?: boolean
  /** The run-plan HUD pill (declared plan + live diff counts) has content to show. */
  hasRunPlanHud?: boolean
  /**
   * The selected model's subscription provider reported that its usage limit
   * is being approached (or was reached). Ambient account state, so it tops
   * the stack — furthest from the composer, above even the goal card.
   */
  hasUsageLimitWarning?: boolean
  /** f64: the conversation's task list has something left to do. */
  hasConversationTasks?: boolean
}): readonly CodevalancheStudioComposerBannerItem[] {
  const items: CodevalancheStudioComposerBannerItem[] = []

  /**
   * `connectedAbove` is DERIVED, never declared per panel.
   *
   * It answers one question — "is another operational panel already stacked
   * directly above me?" — and the answer is a fact about the stack being built,
   * not a property of the panel. Every previous spelling hard-coded it, and
   * hard-coding got it wrong: `approval` said `false` unconditionally and
   * `queue` consulted only `hasPendingApproval`, so with an unavailable mode
   * plus a pending approval the approval banner painted a 20px top radius
   * directly under the mode-unavailable banner's square, border-less bottom
   * edge. A visible seam, in a state nobody had a test for.
   *
   * Deriving it means a sixth operational panel added below gets the right
   * answer without anyone remembering to update a boolean.
   */
  function pushOperational(kind: CodevalancheStudioComposerBannerKind) {
    items.push(Object.freeze({
      kind,
      group: "operational",
      connectedAbove: items.some((item) => item.group === "operational"),
    }))
  }

  if (input.hasUsageLimitWarning) {
    items.push(Object.freeze({ kind: "usage-warning", group: "status", connectedAbove: false }))
  }
  if (input.hasRunPlanHud) {
    items.push(Object.freeze({ kind: "run-hud", group: "status", connectedAbove: false }))
  }
  if (input.hasActiveGoal) {
    items.push(Object.freeze({ kind: "goal", group: "status", connectedAbove: false }))
  }
  if (input.hasConversationTasks) {
    items.push(Object.freeze({ kind: "tasks", group: "status", connectedAbove: false }))
  }
  if (input.hasUnavailableMode) {
    pushOperational("mode-unavailable")
  }
  if (input.hasPendingApproval) {
    pushOperational("approval")
  }
  if (Number.isSafeInteger(input.queuedPromptCount) && input.queuedPromptCount > 0) {
    pushOperational("queue")
  }

  return Object.freeze(items)
}
