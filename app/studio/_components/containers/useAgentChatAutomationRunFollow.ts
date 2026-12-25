"use client"

import { useEffect } from "react"

/**
 * An automation's run is started by the scheduler, so no window holds its id.
 * Opened while it works or waits for an answer, its conversation must still be
 * followed, or the approval card and the live text never show. True while the
 * app reports such a run live here; the run history is read again when it does
 * not list the run yet.
 */
export function useAgentChatAutomationRunFollow(input: {
  /** The run the app reports live for this conversation, whoever started it. */
  liveRunId: string | null | undefined
  runHistory: readonly { readonly runId: string }[]
  refreshRunHistory: () => unknown
}): boolean {
  const { refreshRunHistory } = input
  const runId = input.liveRunId?.startsWith("run_automation_") ? input.liveRunId : null
  const missing = runId !== null && !input.runHistory.some(run => run.runId === runId)
  useEffect(() => {
    if (missing) void refreshRunHistory()
  }, [missing, runId, refreshRunHistory])
  return runId !== null
}
