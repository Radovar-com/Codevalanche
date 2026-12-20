import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"

import type { ChatModelIntelligenceLevel } from "@/app/studio/_components/codevalancheChatModelPolicy"
import {
  readCodevalancheStudioModelAccountSelections,
  type CodevalancheStudioModelAccountMemory,
} from "@/app/studio/_components/codevalancheStudioModelPickerAccountMemory"

type ReasoningMemory = Readonly<Record<string, ChatModelIntelligenceLevel | null>>

/**
 * The composer's per-conversation choices: effort, managed account, harness.
 *
 * Each one is a memory keyed by the conversation and READ IN RENDER from the
 * active key, so the first render after a conversation switch already carries
 * that conversation's own choices. The effort used to be one container-wide
 * value (the previous conversation's level showed until the draft hydration
 * effect ran) and the harness one driver-keyed map (a harness picked in one
 * conversation changed what every other one sent).
 */
export function useAgentChatConversationSelections(activeConversationKey: string) {
  // The effort setter is handed to many callers that do not name a
  // conversation; it writes to the conversation on screen. Moved after commit
  // so an abandoned render cannot point it at a conversation never shown.
  const committedKeyRef = useRef(activeConversationKey)
  useLayoutEffect(() => {
    committedKeyRef.current = activeConversationKey
  }, [activeConversationKey])
  const [reasoningMemory, setReasoningMemory] = useState<ReasoningMemory>({})
  const setSelectedChatModelReasoning = useCallback<Dispatch<SetStateAction<ChatModelIntelligenceLevel | null>>>((next) => {
    const key = committedKeyRef.current
    setReasoningMemory((previous) => {
      const current = previous[key] ?? null
      const value = typeof next === "function" ? next(current) : next
      return Object.hasOwn(previous, key) && current === value ? previous : { ...previous, [key]: value }
    })
  }, [])
  // Per-driver managed-account choices made in the picker (owner verdict
  // 2026-08-18: the account is part of the selection). Applied as a projection
  // over the served options, so every consumer — picker chips, drafts, submit
  // — reads ONE adjusted modelChoice and none can drift. Session-scoped: a
  // fresh models response reasserts the server-named ACTIVE account only
  // through this same projection, never by silently rewriting a chosen one.
  const [chatModelAccountMemory, setChatModelAccountMemory] =
    useState<CodevalancheStudioModelAccountMemory>({})
  // Per CONVERSATION, like the model itself. A flat driver→connection map made
  // the account a session-wide setting: choosing Personal here moved every
  // other open conversation to Personal too, which is the defect the owner
  // reported for the model on 2026-09-02 one dimension over. The read returns
  // a shared frozen empty map so the single-account world keeps the object
  // identity the projection depends on.
  const chatModelAccountSelections = readCodevalancheStudioModelAccountSelections(
    chatModelAccountMemory,
    activeConversationKey,
  )
  // The harness dimension of the exact binding ("model x account x harness"),
  // remembered per conversation exactly like the account: until it existed the
  // picker rendered a harness LABEL and the submitted choice carried whatever
  // the driver defaulted to.
  const [chatModelHarnessMemory, setChatModelHarnessMemory] =
    useState<CodevalancheStudioModelAccountMemory>({})
  const chatModelHarnessSelections = readCodevalancheStudioModelAccountSelections(
    chatModelHarnessMemory,
    activeConversationKey,
  )
  return {
    selectedChatModelReasoning: reasoningMemory[activeConversationKey] ?? null,
    setSelectedChatModelReasoning,
    chatModelAccountMemory,
    setChatModelAccountMemory,
    chatModelAccountSelections,
    chatModelHarnessSelections,
    setChatModelHarnessMemory,
  }
}
