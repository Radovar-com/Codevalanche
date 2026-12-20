import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/**
 * Plan in chat 5.1 (Maintainer, 7 Dec 2026, variant A): in the window of an agent
 * the Coordinator assigned, the steps the Coordinator gave (up to 12, ticked
 * with `codevalanche_step_done`) ARE the plan the chat shows -- no frame,
 * "Steps from the Coordinator · 1 of 4", the same ticks as an ordinary plan.
 * The agent's own plan does not stand beside them, so one list is on screen.
 * With no steps from the Coordinator the agent's own plan shows (5.2).
 */
export type CodevalancheCoordinatorStepsPlan = {
  header: string
  /** 5.5: `mark` "new" on a step a correction of the Coordinator brought. */
  steps: Array<{ id: string; title: string; state: "pending" | "in_progress" | "done"; mark: "new" | null }>
  currentStepId: string | null
  hidesOwnPlan: true
}

export function describeCodevalancheCoordinatorStepsPlan(input: {
  steps: readonly { text: string; done: boolean; new?: boolean }[] | null | undefined
  /** The agent is working on them now: the first open step is the current one. */
  working: boolean
}): CodevalancheCoordinatorStepsPlan | null {
  const given = input.steps ?? []
  if (given.length === 0) return null
  const firstOpen = input.working ? given.findIndex((step) => !step.done) : -1
  const steps = given.map((step, index) => ({
    id: String(index),
    title: step.text,
    state: step.done ? "done" as const : index === firstOpen ? "in_progress" as const : "pending" as const,
    mark: step.new === true ? "new" as const : null,
  }))
  const done = steps.filter((step) => step.state === "done").length
  return {
    header: studioT("studio.planInChat.coordinatorStepsHeader", { done, total: steps.length }),
    steps,
    currentStepId: firstOpen >= 0 ? String(firstOpen) : null,
    hidesOwnPlan: true,
  }
}
