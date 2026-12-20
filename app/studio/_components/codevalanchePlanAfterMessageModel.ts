import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * Plan in chat 4.2 and 4.3 (Maintainer, 7 Dec 2026, variant A): after the agent
 * read a message the person sent while it worked, its plan says what the
 * message changed. The plan drawn is always the last list the agent wrote
 * (4.5): the app ticks, removes and guesses nothing; it only compares that
 * list with the last list written before the message was read.
 *
 *  - 4.2: a step that was not there before reads "new"; a step whose words
 *    changed reads "changed". The notes belong to the turn and go with it.
 *  - 4.3: when the new list dropped steps already ticked, one line stays
 *    above the plan, "Plan before your message · 2 of 5", and opens the old
 *    list on click. When nothing of the old list is left (the agent replaced
 *    it): "Plan abandoned · 2 of 5".
 *  - M4: a plan first written after the message has nothing to compare: no notes.
 */
export type CodevalanchePlanStepLite = Readonly<{ id: string; title: string; state: "pending" | "in_progress" | "done" }>

export type CodevalanchePlanStepMark = "new" | "changed"

export type CodevalanchePlanAfterMessage = Readonly<{
  /** By step id: what the message changed about that step; steps it left alone are absent. */
  marks: Readonly<Record<string, CodevalanchePlanStepMark>>
  /** 4.3: the list before the message, one click away; null when nothing ticked was lost. */
  previous: Readonly<{ line: string; steps: readonly CodevalanchePlanStepLite[]; abandoned: boolean }> | null
}>

const NOTHING: CodevalanchePlanAfterMessage = Object.freeze({ marks: Object.freeze({}), previous: null })

const words = (title: string) => title.replace(/\s+/gu, " ").trim().toLocaleLowerCase()

export function compareCodevalanchePlanAfterMessage(
  before: readonly CodevalanchePlanStepLite[] | null | undefined,
  current: readonly CodevalanchePlanStepLite[],
): CodevalanchePlanAfterMessage {
  if (!before || before.length === 0 || current.length === 0) return NOTHING
  // A step is the same step when its words are the same (the harnesses number
  // steps by position, so an inserted step shifts every id after it); a step
  // whose id stayed while its words changed, and whose old words are gone, is
  // the same step reworded.
  const beforeWords = new Set(before.map((step) => words(step.title)))
  const currentWords = new Set(current.map((step) => words(step.title)))
  const beforeById = new Map(before.map((step) => [step.id, step]))
  const kept = new Set<CodevalanchePlanStepLite>()
  const marks: Record<string, CodevalanchePlanStepMark> = {}
  for (const step of current) {
    if (beforeWords.has(words(step.title))) {
      for (const old of before) if (words(old.title) === words(step.title)) kept.add(old)
      continue
    }
    const reworded = beforeById.get(step.id)
    if (reworded && !currentWords.has(words(reworded.title))) {
      kept.add(reworded)
      marks[step.id] = "changed"
    } else {
      marks[step.id] = "new"
    }
  }
  const done = before.filter((step) => step.state === "done").length
  // Nothing of the old list is left word for word: the agent wrote a new plan
  // (a list reworded whole is a new plan too, whatever its numbering).
  const abandoned = !current.some((step) => beforeWords.has(words(step.title)))
  const droppedTicked = before.some((step) => step.state === "done" && !kept.has(step))
  const previous = abandoned || droppedTicked
    ? Object.freeze({
      line: studioT(abandoned ? "studio.planInChat.planAbandoned" : "studio.planInChat.planBeforeMessage", { done, total: before.length }),
      steps: Object.freeze([...before]),
      abandoned,
    })
    : null
  // A plan the agent replaced whole is a new plan from zero: its steps carry no "new".
  return Object.freeze({ marks: Object.freeze(abandoned ? {} : marks), previous })
}

/**
 * The last list written before the person's message was read, per run: while
 * a message of theirs waits for this run (on its way or with the engine), the
 * plan on screen is the one the message will be read against. Once read, the
 * kept list stays until the run changes -- the next turn starts clean.
 */
export type CodevalanchePlanBeforeMessage = Readonly<{ runId: string | null; steps: readonly CodevalanchePlanStepLite[] | null }>

export function rememberCodevalanchePlanBeforeMessage(
  kept: CodevalanchePlanBeforeMessage,
  input: { runId: string | null; steps: readonly CodevalanchePlanStepLite[] | null; messageWaiting: boolean },
): CodevalanchePlanBeforeMessage {
  const sameRun = kept.runId === input.runId
  if (input.messageWaiting) {
    const steps = input.steps && input.steps.length > 0 ? input.steps : null
    if (sameRun && signature(kept.steps) === signature(steps)) return kept
    return { runId: input.runId, steps }
  }
  return sameRun ? kept : { runId: input.runId, steps: null }
}

const signature = (steps: readonly CodevalanchePlanStepLite[] | null) =>
  steps ? JSON.stringify(steps.map((step) => [step.id, step.title, step.state])) : ""

/** The plan part as drawn: its steps carry their notes, and the old list rides with it (4.2, 4.3). */
export function applyCodevalanchePlanAfterMessage<Part extends {
  steps: Array<{ id: string; title: string; state: "pending" | "in_progress" | "done"; mark?: CodevalanchePlanStepMark | null }>
  previousPlan?: { line: string; steps: Array<{ id: string; title: string; state: "pending" | "in_progress" | "done" }> } | null
}>(part: Part, compared: CodevalanchePlanAfterMessage | null): Part {
  if (!compared || (compared.previous === null && Object.keys(compared.marks).length === 0)) return part
  return {
    ...part,
    steps: part.steps.map((step) => (compared.marks[step.id] ? { ...step, mark: compared.marks[step.id] } : step)),
    previousPlan: compared.previous ? { line: compared.previous.line, steps: compared.previous.steps.map((step) => ({ ...step })) } : null,
  }
}
