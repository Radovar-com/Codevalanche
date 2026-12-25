/**
 * "Force stop" in the PC-load notice is the composer's Stop, addressed to one
 * run by its id: the same engine command (`runs.cancel`, reason "user", the
 * engine holds the queue behind it) and the same reading of its answer
 * (`stopAgentChatDesktopRun`). It never kills a process: the engine ends the
 * run the way it ends any stopped run, so the transcript and the queue stay
 * whole.
 *
 * Which run: the sampler names the run that started the heavy process, which
 * for an agent kept alive between turns can be an earlier turn. The live run
 * of the same conversation, as the running-work list knows it, is the one Stop
 * can end; when the conversation has none, there is nothing to stop and the
 * button is not drawn.
 */
import { useCallback } from "react"

import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { requestCodevalancheAgentRunCancel } from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { stopAgentChatDesktopRun } from "./containers/agentChatStopRunActions.ts"
import { noteAgentChatPersonStop } from "./containers/agentChatReturnedFollowUp.ts"
import { readStudioEngineRunningWork } from "./codevalancheStudioEngineState.ts"
import { resolveCodevalancheHostLoadStopTarget } from "./codevalancheHostLoadStopTarget.ts"
import type { CodevalancheHostLoadStopTarget } from "./codevalancheHostLoadModel.ts"
import type { CodevalancheHostLoadHeavyRun } from "./codevalancheHostLoadSource.ts"
import { CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS, useCodevalancheRunningWork } from "./useCodevalancheRunningWork.ts"

export type CodevalancheHostLoadForceStopOutcome = "stopped" | "ended" | "stopping" | "unconfirmed" | "failed"

export type CodevalancheHostLoadForceStop = (runId: string) => Promise<CodevalancheHostLoadForceStopOutcome>

export const forceStopCodevalancheHostLoadRun: CodevalancheHostLoadForceStop = async (runId) => {
  // As at the composer's Stop: a message still on its way to this turn goes back to the person.
  const run = readStudioEngineRunningWork().items.find(item => item.runId === runId)
  if (run?.workspaceId && run.conversationId) noteAgentChatPersonStop(`${run.workspaceId}:${run.conversationId}`)
  const outcome = await stopAgentChatDesktopRun({
    runId,
    response: requestCodevalancheAgentRunCancel({ runId, autoCancelIfSafe: true }, codevalancheRouteFetch),
  })
  if (outcome.stopped) return "stopped"
  if (outcome.ended) return "ended"
  if (outcome.timedOut) return "unconfirmed"
  if (outcome.pending) return "stopping"
  return "failed"
}

/**
 * The resolver over the window's one running-work list, at the background
 * notice's cadence (the list is already watched for the whole studio session,
 * so this adds no request).
 */
export function useCodevalancheHostLoadStopTarget(): CodevalancheHostLoadStopTarget {
  const { items } = useCodevalancheRunningWork({ pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS })
  return useCallback((run: CodevalancheHostLoadHeavyRun) => resolveCodevalancheHostLoadStopTarget(items, run), [items])
}
