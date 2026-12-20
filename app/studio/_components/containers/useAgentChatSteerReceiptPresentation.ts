import { useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react"
import {
  getCodevalancheSessionSnapshot,
  getCodevalancheSessionServerSnapshot,
  subscribeToCodevalancheSession,
} from "../../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import type { CodevalancheComposerSteerAttempt } from "../../../../lib/ai/codevalancheComposerFollowUpContract.ts"
import { recordAgentChatHarnessSteerDelivery, type AgentChatHarnessTelemetry } from "../../../../lib/agent/codevalancheChatLiveState.ts"
import { readAgentChatComposerSteerReceiptsForConversation, type AgentChatComposerSteerAttemptsByConversation } from "./agentChatComposerSteerReceiptState.ts"
import { requireAgentChatConversationHarnessTelemetry } from "./agentChatRunEventHandlers.ts"
import type { StudioComposerDraftStorageSubject } from "./studioComposerDraftStorage.ts"

const EMPTY_ATTEMPTS: AgentChatComposerSteerAttemptsByConversation = new Map()
const readGeneration = () => getCodevalancheSessionSnapshot().sessionGeneration
const readServerGeneration = () => getCodevalancheSessionServerSnapshot().sessionGeneration

/** Scope the existing mutable harness projection and keep local attempts separate. */
export function useAgentChatSteerReceiptPresentation(
  { tenantId, userId }: StudioComposerDraftStorageSubject,
  conversationKey: string,
) {
  const generation = useSyncExternalStore(subscribeToCodevalancheSession, readGeneration, readServerGeneration)
  const owner = useMemo(() => ({
    harnessTelemetryByConversationRef: { current: new Map<string, AgentChatHarnessTelemetry>() },
    pendingSteerAttemptRef: { current: new Map<string, CodevalancheComposerSteerAttempt>() },
  }), [generation, tenantId, userId])
  const latest = useRef({ owner, conversationKey })
  latest.current = { owner, conversationKey }
  const [local, setLocal] = useState<{ owner: typeof owner; attempts: AgentChatComposerSteerAttemptsByConversation } | null>(null)
  const [receiptRevision, redrawReceipts] = useReducer((previous: number) => previous + 1, 0)
  const attempts = local?.owner === owner ? local.attempts : EMPTY_ATTEMPTS
  const receipts = useMemo(() => readAgentChatComposerSteerReceiptsForConversation(
    attempts, conversationKey, owner.harnessTelemetryByConversationRef.current.get(conversationKey)?.steers,
  ), [attempts, conversationKey, owner, receiptRevision])

  function isCurrent() {
    const current = getCodevalancheSessionSnapshot()
    return latest.current.owner === owner && current.sessionGeneration === generation
      && (!current.session || (current.session.tenantId === tenantId && current.session.userId === userId))
  }
  function onSteerReceiptsChanged(key: string) {
    if (isCurrent() && latest.current.conversationKey === key) redrawReceipts()
  }
  function recordAcceptedSteer(delivery: Parameters<typeof recordAgentChatHarnessSteerDelivery>[1]) {
    if (!isCurrent()) return
    const telemetry = requireAgentChatConversationHarnessTelemetry(owner.harnessTelemetryByConversationRef.current, conversationKey)
    if (recordAgentChatHarnessSteerDelivery(telemetry, delivery)) onSteerReceiptsChanged(conversationKey)
  }

  return {
    ...owner, scope: owner, receipts, isCurrent, onSteerReceiptsChanged, recordAcceptedSteer,
    setComposerSteerAttemptsByConversation(update: (current: AgentChatComposerSteerAttemptsByConversation) => AgentChatComposerSteerAttemptsByConversation) {
      if (!isCurrent()) return
      setLocal((current) => {
        if (!isCurrent()) return current
        const before = current?.owner === owner ? current.attempts : EMPTY_ATTEMPTS
        const next = update(before)
        return next === before ? current : { owner, attempts: next }
      })
    },
  }
}
