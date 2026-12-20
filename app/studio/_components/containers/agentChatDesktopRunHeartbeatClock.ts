import type { StudioAction } from "../../_state/studioReducer.ts"
import type { StudioAgentRunContext } from "./useStudioRunController.ts"
import type { CodevalancheAgentRunStreamHeartbeat } from "../../../../lib/agent/codevalancheAgentRunStreamHeartbeat.ts"
import { resolveAgentChatDesktopRunStartedAtMs } from "./agentChatDesktopRunReattachment.ts"

type AgentChatDesktopRunClockInput = {
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
}

/**
 * Re-anchor the live row to the run's own start, as the server reports it on a
 * heartbeat. The row's clock is set to `Date.now()` at submit time; the server
 * knows when the run actually started, and that is the number that survives a
 * reattachment.
 */
export function applyAgentChatDesktopServerRunHeartbeatClock(
  input: AgentChatDesktopRunClockInput,
  runContext: StudioAgentRunContext,
  heartbeat: CodevalancheAgentRunStreamHeartbeat,
  nowMs: number = Date.now(),
): void {
  const startedAtMs = resolveAgentChatDesktopRunStartedAtMs({
    serverStartedAt: heartbeat.startedAt,
    serverElapsedMs: heartbeat.elapsedMs,
    nowMs,
    fallbackStartedAtMs: null,
  })
  if (startedAtMs === null) return
  input.dispatchChatActionForConversation(runContext.conversationKey, {
    type: "chat/setRunningStartedAt",
    startedAtMs,
  })
}
