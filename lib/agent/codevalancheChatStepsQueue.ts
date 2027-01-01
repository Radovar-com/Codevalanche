/**
 * Claude Code asks for several commands at once and runs them one after
 * another. Only a command that has run for about three seconds is announced
 * (`task_started`), so while one is announced and running, a later one that is
 * not announced is still waiting: it has no start and no duration of its own
 * until the command before it ends.
 */
export type CodevalancheChatStepQueue = "announced" | "waiting" | "behind"

type QueuedStep = {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly background: string | null
  startedAtMs: number | null
  readonly endedAtMs: number | null
  readonly reportedDurationMs: number | null
  queue?: CodevalancheChatStepQueue
  version: number
}

const takesTurns = (step: QueuedStep) => step.kind === "command" && step.id.startsWith("claude:") && step.background === null
const holdsTheTurn = (step: QueuedStep) => takesTurns(step) && step.status === "running" && step.queue === "announced"

/** Claude Code said this command runs: every later one it has not announced waits for it. */
export function announceCodevalancheChatCommand(order: readonly QueuedStep[], step: QueuedStep | undefined): boolean {
  if (!step || !takesTurns(step) || step.status !== "running") return false
  step.queue = "announced"
  step.version += 1
  for (const later of order.slice(order.indexOf(step) + 1)) {
    if (!takesTurns(later) || later.status !== "running" || later.queue === "announced") continue
    later.queue = "waiting"
    later.version += 1
  }
  return true
}

/** Asked for while an announced command still runs: it waits too. */
export function joinCodevalancheChatCommands<Step extends QueuedStep>(order: readonly QueuedStep[], step: Step): Step {
  if (takesTurns(step) && step.status === "running" && order.some(holdsTheTurn)) step.queue = "waiting"
  return step
}

/** This command ended: the ones that waited behind it start now, unless another still holds the turn. */
export function releaseCodevalancheChatCommands(order: readonly QueuedStep[], step: QueuedStep): void {
  const atMs = step.endedAtMs
  if (!takesTurns(step) || atMs === null || order.some(holdsTheTurn)) return
  for (const later of order.slice(order.indexOf(step) + 1)) {
    if (later.status !== "running" || (later.queue !== "waiting" && later.queue !== "behind")) continue
    later.startedAtMs = atMs
    later.queue = "behind"
    later.version += 1
  }
}

/** How long a step took, as shown: one that never started its turn has no duration. */
export function codevalancheChatStepDuration(step: QueuedStep, startedAtMs: number | null): number | null {
  if (step.reportedDurationMs !== null) return step.reportedDurationMs
  const measured = step.status !== "running" && startedAtMs !== null && step.endedAtMs !== null && step.endedAtMs >= startedAtMs
  return measured ? step.endedAtMs - startedAtMs : null
}
