import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
} from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentStudioRemoteApproval } from "./codevalancheAgentStudioProjectionTypes.ts"
import { findPendingRemoteApproval as findPendingRemoteApprovalWithOccurrence } from "./codevalancheAgentHumanRequestOccurrence.ts"

// Pure journal readers shared by the run history rows and the chat presentation
// owner. They stay free of the replay so the owner never imports itself back.
export const CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_REASON = "stopped_when_codevalanche_closed"

export function wasCodevalancheAgentRunStoppedWhenAppClosed(state: Pick<CodevalancheAgentRunState, "stopBoundary">): boolean {
  return state.stopBoundary?.phase === "cancelled" && state.stopBoundary.whenClosed === true
}

export function findPendingRemoteApproval(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentStudioRemoteApproval | null {
  // 1.1.0: the remote approval carries the request occurrence it answers.
  return findPendingRemoteApprovalWithOccurrence(state, events)
}
