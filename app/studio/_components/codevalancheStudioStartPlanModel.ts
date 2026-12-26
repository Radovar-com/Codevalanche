import type { ProjectsStartPlan, ProjectsStartPlanAfter } from "../../../lib/projects/codevalancheProjectsView.ts"

/** F02: what the owner chose for one part of a plan. `agent`: one that exists does it, instead of a new one. */
export type StartPlanChoice = { included: boolean; agent: string | null; model: string | null; effort: string | null; after: ProjectsStartPlanAfter[] }

/** What the owner already pressed Start on, or the plan as the Coordinator made it. */
export function startPlanChoices(plan: ProjectsStartPlan): StartPlanChoice[] {
  if (plan.chosen?.length) return plan.parts.map((part, index) => {
    const chosen = plan.chosen!.find(choice => choice.part === index)
    return chosen ? { included: true, agent: chosen.agent, model: chosen.model, effort: chosen.effort, after: chosen.after }
      : { included: false, agent: null, model: part.model, effort: part.effort, after: part.after }
  })
  return plan.parts.map(part => ({ included: true, agent: null, model: part.model, effort: part.effort, after: part.after }))
}

/** The parts of the plan that part `index` waits for and that still start. */
export function startPlanWaitsFor(choices: readonly StartPlanChoice[], index: number): number[] {
  const choice = choices[index]
  return !choice || choice.agent ? [] : choice.after.flatMap(after => "part" in after && choices[after.part]?.included ? [after.part] : [])
}

/** The parts `index` can wait for: never itself, and never one that waits for it, directly or through others. */
export function startPlanCanWaitFor(choices: readonly StartPlanChoice[], index: number): number[] {
  const waits = (from: number, seen = new Set<number>()): boolean => from === index
    || (!seen.has(from) && (seen.add(from), startPlanWaitsFor(choices, from).some(next => waits(next, seen))))
  return choices.flatMap((choice, other) => choice.included && !waits(other) ? [other] : [])
}

/** What the owner's start sends: only what starts, with nothing left waiting for a part that does not. */
export function startPlanBody(plan: ProjectsStartPlan, choices: readonly StartPlanChoice[]) {
  return { action: "start_plan", planId: plan.planId, parts: choices.flatMap((choice, part) => !choice.included ? [] : [choice.agent
    ? { part, agent: choice.agent }
    : { part, ...choice.model ? { model: choice.model, ...choice.effort ? { effort: choice.effort } : {} } : {},
      after: [...startPlanWaitsFor(choices, part), ...choice.after.flatMap(after => "agent" in after ? [after.agent] : [])] }]) }
}
