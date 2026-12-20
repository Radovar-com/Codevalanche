import type { PausedRun } from "./pausedAgentRunSchema.ts"

export class PausedAgentRunCapacityError extends Error {
  readonly code = "paused_agent_run_capacity_exhausted"

  constructor() {
    super("paused_agent_run_capacity_exhausted")
    this.name = "PausedAgentRunCapacityError"
  }
}

export function isPausedAgentRunPermissionCleanupPending(pausedRun: PausedRun) {
  if (pausedRun.resumeLifecycle?.state !== "cancelled") return false
  if (pausedRun.resumeLifecycle.permissionCleanup?.state === "completed") return false
  // Legacy cancelled records predate the explicit cleanup marker. A persisted
  // authorization means they stopped in, or may have stopped in, the split
  // between the durable tombstone and permission-store cleanup.
  return Boolean(pausedRun.originalInput.writeAuthorization)
}

export function retainPausedAgentRuns(entries: PausedRun[], max: number) {
  if (entries.length <= max) return entries
  const active = entries.filter((entry) => !isTerminalPausedRun(entry))
  if (active.length > max) {
    throw new PausedAgentRunCapacityError()
  }
  const completedBudget = max - active.length
  const retainedCompleted = completedBudget > 0
    ? entries
        .filter(isTerminalPausedRun)
        .slice(-completedBudget)
    : []
  const retained = new Set([...active, ...retainedCompleted])
  return entries.filter((entry) => retained.has(entry))
}

function isTerminalPausedRun(entry: PausedRun) {
  return entry.resumeLifecycle?.state === "completed" || (
    entry.resumeLifecycle?.state === "cancelled" &&
    !isPausedAgentRunPermissionCleanupPending(entry)
  )
}
