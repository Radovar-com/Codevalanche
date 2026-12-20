import type {
  PausedRun,
} from "./pausedAgentRunSchema.ts"

// Stable public facade. Runtime implementation lives in cohesive modules so
// existing callers keep the same import path without coupling those modules
// back to this compatibility surface.
export type PausedAgentRun = PausedRun

export { listPausedAgentRunsForControlPlane } from "./pausedAgentRunControlPlaneRead.ts"
export {
  deletePausedAgentRun,
  listPausedAgentRuns,
  readPausedAgentRun,
  recordPausedAgentRun,
} from "./pausedAgentRunRepository.ts"
export {
  isPausedAgentRunPermissionCleanupPending,
  PausedAgentRunCapacityError,
} from "./pausedAgentRunRetention.ts"
