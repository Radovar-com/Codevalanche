import { createContext } from "react"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"

export const AgentChatStopFeedbackContext = createContext<string | null>(null)

/** Give only the timeline a temporary indication of this exact Stop press. */
export function presentAgentChatStopFeedback(
  projection: CodevalancheAgentStudioProjection | null,
  feedbackRunId: string | null,
  showLiveStatus: boolean,
) {
  if (!feedbackRunId || projection?.runId !== feedbackRunId
    || !hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(projection), "mayStillAct")) {
    return { projection, showLiveStatus }
  }
  return { projection: { ...projection, status: "cancel_requested" as const }, showLiveStatus: true }
}
