"use client"

import { useEffect, useState } from "react"
import { getCodevalancheAgentRunHistory, lookupCodevalancheAgentSendReceipt } from "@/lib/agent/codevalancheAgentProtocolClient"
import { readCodevalancheAgentRunStatusCapabilities } from "@/lib/agent/codevalancheAgentRunStatusTable"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readCodevalancheStudioFormattingLocale, translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheDuration } from "@/lib/localization/codevalancheDisplayFormat"
import { scheduleCancellableBrowserTimeout } from "@/lib/ui/browserTimer"
import { CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS, useCodevalancheRunningWork } from "./useCodevalancheRunningWork"
import { updateTaskRun, type StartedSuggestion } from "./suggestedTaskState"

const fields = ["runId","workspaceId","conversationId","liveness","status","needsAttention","elapsedMs"] as const

// The row follows the click's admission, never the latest run in that chat.
// Live transitions come from Studio's shared feed. Read history on return or
// removal from the feed, then keep the confirmed outcome across restarts.
export function SuggestedTaskProgress({group,row,workspaceId,workspaceRoot}: {
  group: string; row: StartedSuggestion; workspaceId: string; workspaceRoot?: string | null
}) {
  const {target,admissionKey,runId} = row
  const {items} = useCodevalancheRunningWork({
    workspaceId, conversationId:target, fields, pollMs:CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS,
  })
  const live = items.find(item=>item.runId === runId && item.workspaceId === workspaceId
    && item.conversationId === target && (item.liveness === "live" || item.needsAttention))
  const liveId = live?.runId
  const [lastStatus,setLastStatus] = useState<string>()
  useEffect(()=>{
    if (!target || !admissionKey || !workspaceRoot || liveId) return
    const scope = {workspaceId,workspaceRoot,conversationId:target,admissionKey}
    const controller = new AbortController()
    const {signal} = controller
    let cancel: (()=>void) | undefined
    let retries = 0
    const delays = [1000,3000,10000]
    async function refresh() {
      if (signal.aborted) return
      if (!runId) {
        const receipt = await lookupCodevalancheAgentSendReceipt(scope,codevalancheRouteFetch,signal)
        if (!receipt || signal.aborted) return false
        updateTaskRun(group,row,receipt.runId,"sent")
        return true
      }
      const history = await getCodevalancheAgentRunHistory({
        workspaceRoot:scope.workspaceRoot, fetchImpl:(path,init)=>codevalancheRouteFetch(path,{...init,signal}),
      })
      if (signal.aborted || !history.ok) return false
      const match = history.runs.find(run=>run.runId === runId && run.workspaceId === workspaceId && run.conversationId === target)
      const status = match?.nativeRunStatus ?? match?.status
      const state = readCodevalancheAgentRunStatusCapabilities(status)
      if (!state?.terminal || !state.outcome) {
        setLastStatus(status)
        return false
      }
      updateTaskRun(group,row,runId,state.outcome === "succeeded" ? "done" : state.outcome === "stopped" ? "stopped" : "failed")
      return true
    }
    function check() {
      void refresh().catch(()=>false).then(resolved=>{
        if (!signal.aborted && !resolved && retries < delays.length) cancel = scheduleCancellableBrowserTimeout(check,delays[retries++])
      })
    }
    queueMicrotask(check)
    return ()=>{controller.abort();cancel?.()}
  },[group,row,workspaceId,workspaceRoot,liveId,admissionKey,runId,target])

  const state = readCodevalancheAgentRunStatusCapabilities(live?.status ?? lastStatus)
  if (live?.needsAttention || state?.awaitsPersonGate || state?.awaitsRecoveryChoice) return t("studio.steps.status.waiting")
  if (!state?.occupiesTurn) return t("studio.runCard.elicitation.resultSent")
  return <>{t("studio.liveStatus.working")}{live?.elapsedMs != null ? <span className="hidden @[22rem]:inline"> · <bdi>{formatCodevalancheDuration(live.elapsedMs,{locale:readCodevalancheStudioFormattingLocale(),omitZeroTail:true})}</bdi></span> : null}</>
}
