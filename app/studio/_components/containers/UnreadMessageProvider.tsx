"use client"

import type { ReactNode } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { hasCodevalancheHarnessUnreadMessageControls } from "@/lib/ai/codevalancheHarnessRuntimeAdapterObserver"
import { requestUnreadMessage } from "@/lib/agent/codevalancheUnreadMessageClient"
import { UnreadMessageContext } from "../UnreadMessageActions"
import { createAgentChatUnreadMessages, leaveQueuedPromptInItsBox } from "./agentChatUnreadMessages"
import type { useAgentChatComposerQueue } from "./useAgentChatComposerQueue"
import type { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"
import type { useAgentChatDelivery } from "./useAgentChatDelivery"
import type { useAgentChatRunStream } from "./useAgentChatRunStream"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"

/** What "Send now" and the X do in the open conversation. */
export function UnreadMessageProvider({ conversationId, session, draft, composer, run, delivery, children }: {
  conversationId: string
  session: ReturnType<typeof useAgentChatSessionState>
  draft: Pick<ReturnType<typeof useAgentChatDraftAttachments>, "patchStoredComposerDraft">
  composer: ReturnType<typeof useAgentChatComposerQueue>
  run: ReturnType<typeof useAgentChatRunStream>
  delivery: ReturnType<typeof useAgentChatDelivery>
  children: ReactNode
}) {
  const { activeConversationKey, activeConversationKeyRef } = session
  const runId = run.readWorkingRunId()
  const binding = runId && run.desktopAgentProjection?.runId === runId ? run.desktopAgentProjection.runModelBinding : undefined
  const isCurrent = () => activeConversationKeyRef.current === activeConversationKey
  const controls = createAgentChatUnreadMessages({
    liveRunId: runId && hasCodevalancheHarnessUnreadMessageControls(binding?.modelChoice.harnessId) ? runId : null,
    request: requestUnreadMessage,
    readRows: session.readQueuedPrompts,
    refreshRows: () => composer.queueAuthority.refresh(),
    steerRow: async (promptId) => await delivery.handleSteerQueuedPrompt(promptId) === "delivered",
    removeRow: ({ queueRowId, queueRowRevision }) =>
      composer.queueAuthority.changeWaitingMessage({ kind: "remove", rowId: queueRowId, expectedRowRevision: queueRowRevision }),
    boxHasOwnFiles: () => {
      const { composerReferences, pendingChatAttachments } = session.getConversationChatState(activeConversationKey)
      return composerReferences.length > 0 || pendingChatAttachments.length > 0
    },
    putInBox: composer.handleTakeQueuedPromptBack,
    leaveInItsBox: (row) => leaveQueuedPromptInItsBox(row, {
      words: session.getConversationChatState(activeConversationKey).agentPrompt,
      dispatch: (action) => session.dispatchChatActionForConversation(activeConversationKey, action),
      save: (saved) => draft.patchStoredComposerDraft(conversationId, saved),
    }),
    isCurrent,
    warn: () => {
      if (isCurrent()) session.setStudioFeedbackToast({ kind: "error", message: studioT("studio.queue.changeUnconfirmed") })
    },
  })
  return <UnreadMessageContext.Provider value={run.uiStateOverride ? null : controls}>{children}</UnreadMessageContext.Provider>
}
