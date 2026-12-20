import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import { canStopCodevalancheRunningWorkItem } from "./codevalancheRunningWorkPresentation.ts"
import type { CodevalancheHostLoadHeavyRun } from "./codevalancheHostLoadSource.ts"

/** The live, stoppable run of the heavy entry's conversation, else the sampled run itself if it is still live. */
export function resolveCodevalancheHostLoadStopTarget(
  items: readonly CodevalancheRunningWorkItem[],
  run: CodevalancheHostLoadHeavyRun,
): string | null {
  const stoppable = items.filter(item => item.liveness === "live" && canStopCodevalancheRunningWorkItem(item))
  if (run.conversationId) {
    const current = stoppable.find(item => item.conversationId === run.conversationId)
    if (current) return current.runId
  }
  return run.runId ? stoppable.find(item => item.runId === run.runId)?.runId ?? null : null
}

