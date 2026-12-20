import { replayCodevalancheAgentRunState } from "./codevalancheAgentRunStateReducer.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
} from "./codevalancheAgentPlatformKernel.ts"

/**
 * Replays durable agent events for read-only Studio projections.  It is kept
 * separate from the platform kernel so browser consumers do not load provider
 * execution or MCP authority code.
 */
export function replayCodevalancheAgentRun(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentRunState {
  return replayCodevalancheAgentRunState(events)
}
