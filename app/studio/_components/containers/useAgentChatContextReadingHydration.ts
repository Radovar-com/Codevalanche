"use client"

import { useEffect, useRef } from "react"
import { restoreCodevalancheAgentStudioRun } from "@/lib/agent/codevalancheAgentStudioClient"
import type { CodevalancheAgentStudioProjection, CodevalancheAgentStudioRunHistoryItem } from "@/lib/agent/codevalancheAgentStudioProjection"
import { isAgentChatRunHydrationTerminalStatus, selectAgentChatContextReadingRunToHydrate } from "./agentChatInterruptedRunHydration.ts"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"

/**
 * L7 (plan nota 10): the Coordinator's and each agent's window show their own context even when their newest turn
 * was started by the project engine and finished before this window read it. The run is read once, through the same
 * scoped read an opened run uses, and only its context reading is kept; the transcript and the run's controls stay
 * with the paths that own them (see `selectAgentChatContextReadingRunToHydrate`).
 */
export function useAgentChatContextReadingHydration(input: {
  workspaceId: string
  conversationId: string
  activeConversationKey: string
  activeConversationKeyRef: { current: string }
  projection: Pick<CodevalancheAgentStudioProjection, "runId" | "status"> | null
  hasContextReading: boolean
  runHistory: readonly CodevalancheAgentStudioRunHistoryItem[]
  captureModelAuthorityTicket: () => StudioConversationChatAuthorityTicket
  isModelAuthorityTicketCurrent: (ticket: StudioConversationChatAuthorityTicket) => boolean
  setSettledContextOccupancy: (conversationKey: string, occupancy: CodevalancheAgentStudioProjection["contextOccupancy"], runId: string) => void
}) {
  // Only the latest settled authority is needed per conversation and run.
  const settledReads = useRef(new Map<string, string>())
  const latest = useRef(input)
  latest.current = input
  const conversationKey = input.activeConversationKey
  const { modelAuthorityIdentity, modelAuthorityEpoch } = input.captureModelAuthorityTicket()
  const runId = selectAgentChatContextReadingRunToHydrate({
    conversationId: input.conversationId,
    projection: input.projection,
    hasContextReading: input.hasContextReading,
    runHistory: input.runHistory,
    isAlreadyAttempted: candidate => settledReads.current.get(`${conversationKey}\u001f${candidate}`) === modelAuthorityIdentity,
  })
  useEffect(() => {
    if (!runId) return
    const current = latest.current
    const attemptKey = `${conversationKey}\u001f${runId}`
    const controller = new AbortController()
    const ticket = current.captureModelAuthorityTicket()
    const isCurrent = () => !controller.signal.aborted && latest.current.activeConversationKeyRef.current === conversationKey
      && latest.current.isModelAuthorityTicketCurrent(ticket)
    void restoreCodevalancheAgentStudioRun({ runId, observeOnly: true, pageEvents: {}, signal: controller.signal, isCurrent,
      expectedScope: { workspaceId: current.workspaceId, conversationId: current.conversationId } })
      .then(result => {
        if (!isCurrent()) return
        // A pending read keeps its effect on ordinary renders. A retired owner never marks it read.
        settledReads.current.set(attemptKey, ticket.modelAuthorityIdentity)
        if (result.ok && result.projection.runId === runId && result.projection.contextOccupancy
          && isAgentChatRunHydrationTerminalStatus(result.nativeRunStatus ?? result.projection.status)) {
          latest.current.setSettledContextOccupancy(conversationKey, result.projection.contextOccupancy, runId)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [conversationKey, runId, modelAuthorityIdentity, modelAuthorityEpoch])
}
