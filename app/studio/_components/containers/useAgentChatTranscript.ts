"use client"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useEffect } from "react"
import { useNowMs } from "@/hooks/useNowMs"
import { resolveCodevalancheStudioModelPickerAnchor } from "@/app/studio/_components/codevalancheStudioModelPickerGeometry"
import { useAgentChatWorkspaceRevisionContinuity, useAgentChatComposerDraftHydration } from "./useAgentChatDraftContinuity"
import { consumePendingLeavingComposerCarry } from "./agentChatLeavingComposerCarry.ts"
import { useCodevalancheDesktopPowerActivity } from "@/app/studio/_components/useCodevalancheDesktopPowerActivity"
import { migrateStoredStudioChatLocalEntries, readStoredStudioChatLocalEntries } from "./studioChatLocalEntriesStorage"
import { useAgentChatAiReviewLedger } from "./useAgentChatAiReview"
import { claimStudioChatLocalEntriesAuthority } from "./agentChatLocalEntriesOwner"
import { noteCodevalancheModelPickerClose } from "../codevalancheModelPickerCloseTrace"
import { useAgentChatScrollController } from "./useAgentChatScrollController"
import { resolveAgentChatWatchedRunPresentation } from "./agentChatWatchedRun.ts"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"
import type { useAgentChatModelAccess } from "./useAgentChatModelAccess"
import type { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"
import type { useAgentChatRunStream } from "./useAgentChatRunStream"

const CHAT_RESET = "chat/resetRunningProgress" as const

export function useAgentChatTranscript(
  input: AgentChatContainerProps,
  sessionState: ReturnType<typeof useAgentChatSessionState>,
  access: ReturnType<typeof useAgentChatModelAccess>,
  draftState: ReturnType<typeof useAgentChatDraftAttachments>,
  run: ReturnType<typeof useAgentChatRunStream>,
) {
  const {
    textDirection, dispatch, activeConversationKey, modelAuthorityIdentity, setSelectedChatModelReasoning,
    setWorkspaceRevisionNotice, aiReviewState, chatModelNotices, chatModelPickerRef,
    workspaceRevisionWorkspaceIdRef, workspaceRevisionRef, latestObservedWorkspaceRevisionRef,
    activeStudioRunRegistry, activeConversationKeyRef, isActiveConversationChatStateCurrent, chat,
  } = sessionState
  const { terminalDefaultChatModelId } = access
  const {
    composerDraftRef, captureComposerDraftHydrationState, patchActiveComposerDraft,
    patchStoredComposerDraft, getComposerDraftWorkspaceRevision, getActiveComposerDraftWorkspaceRevision,
    raiseWorkspaceRevisionNotice, getWorkspaceRevisionSensitiveBaseline,
    setActiveComposerDraftWorkspaceRevision, locallyRestoredComposerModelRef,
  } = draftState
  const { desktopAgentProjection, agentChatRunActivity, watchedRunEvidence } = run

  useEffect(() => {
    if (!chat.chatModelPickerOpen) {
      return
    }
    function handlePointerDown(event: PointerEvent) {
      const container = chatModelPickerRef.current
      const target = event.target
      const targetNode = target instanceof Node ? target : null
      const isModelPickerOverlay = target instanceof Element &&
        Boolean(target.closest("[data-codevalanche-model-picker-overlay='true']"))
      if (container && targetNode && !container.contains(targetNode) && !isModelPickerOverlay) {
        noteCodevalancheModelPickerClose("outside-press")
        dispatch({ type: "chat/setModelPickerOpen", open: false })
      }
    }
    function handleKeydown(event: KeyboardEvent) {
      // shortcut: model-picker-close
      if (event.key === "Escape") {
        noteCodevalancheModelPickerClose("escape")
        dispatch({ type: "chat/setModelPickerOpen", open: false })
      }
    }
    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("keydown", handleKeydown)
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("keydown", handleKeydown)
    }
  }, [chat.chatModelPickerOpen])
  useEffect(() => {
    if (chat.isRunningAgent) {
      if (chat.chatModelPickerOpen) noteCodevalancheModelPickerClose("run-started")
      dispatch({ type: "chat/setModelPickerOpen", open: false })
    }
  }, [chat.isRunningAgent])
  // Performance & Power: a running agent is qualifying work. This only REPORTS
  // it — whether Windows is asked to stay awake is decided by the setting, in
  // Electron main. When the run ends, or this view unmounts, the claim is
  // retracted immediately.
  useCodevalancheDesktopPowerActivity({
    kind: "agent_run",
    workId: activeConversationKey,
    active: chat.isRunningAgent === true,
  })
  useAgentChatWorkspaceRevisionContinuity({
    input, chat, activeConversationKey, activeConversationKeyRef, modelAuthorityIdentity,
    isActiveConversationChatStateCurrent, workspaceRevisionRef, workspaceRevisionWorkspaceIdRef,
    latestObservedWorkspaceRevisionRef, getActiveComposerDraftWorkspaceRevision, getWorkspaceRevisionSensitiveBaseline,
    setWorkspaceRevisionNotice, setActiveComposerDraftWorkspaceRevision, raiseWorkspaceRevisionNotice,
  })
  useEffect(() => {
    if (!chat.chatModelPickerOpen) {
      dispatch({ type: "chat/setModelPickerView", view: "root" })
    }
  }, [chat.chatModelPickerOpen])
  useEffect(() => {
    if (!chat.chatModelPickerOpen) {
      dispatch({ type: "chat/setModelPickerAnchor", anchor: null })
      return
    }
    function updateChatModelPickerAnchor() {
      const container = chatModelPickerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      dispatch({
        type: "chat/setModelPickerAnchor",
        anchor: resolveCodevalancheStudioModelPickerAnchor({
          trigger: rect,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          direction: textDirection,
        }),
      })
    }
    updateChatModelPickerAnchor()
    window.addEventListener("resize", updateChatModelPickerAnchor)
    window.addEventListener("scroll", updateChatModelPickerAnchor, true)
    return () => {
      window.removeEventListener("resize", updateChatModelPickerAnchor)
      window.removeEventListener("scroll", updateChatModelPickerAnchor, true)
    }
  }, [chat.chatModelPickerOpen, textDirection])
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent) return
    if (!claimStudioChatLocalEntriesAuthority(
      modelAuthorityIdentity,
      input.selectedWorkspace.id,
      input.conversationId,
    )) return
    const storedEntries = readStoredStudioChatLocalEntries(input.selectedWorkspace.id, input.conversationId)
    if (storedEntries.length === 0) return
    dispatch({ type: "chat/addLocalEntries", entries: storedEntries })
    void migrateStoredStudioChatLocalEntries(input.selectedWorkspace.id, input.conversationId, storedEntries)
  }, [activeConversationKey, input.conversationId, input.selectedWorkspace.id, isActiveConversationChatStateCurrent, modelAuthorityIdentity])
  const { isReadingSavedModel, hasNoModelOfItsOwn } = useAgentChatComposerDraftHydration({
    input, chat, dispatch, activeConversationKey, activeConversationKeyRef, modelAuthorityIdentity,
    isActiveConversationChatStateCurrent, workspaceRevisionRef, composerDraftRef, locallyRestoredComposerModelRef,
    getComposerDraftWorkspaceRevision, captureComposerDraftHydrationState, patchActiveComposerDraft,
    setSelectedChatModelReasoning, terminalDefaultChatModelId,
    takeLeavingComposerCarry: (openedBody) => {
      const taken = consumePendingLeavingComposerCarry({ workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId }, openedBody, Date.now())
      if (!taken) return null
      // The conversation the words were typed into gets back what it had.
      if (taken.source.workspaceId === input.selectedWorkspace.id) patchStoredComposerDraft(taken.source.conversationId, { body: taken.sourceBody })
      return taken.body
    },
  })
  useAgentChatAiReviewLedger(input, aiReviewState)
  const streamingContentLength = chat.localEntries.reduce((total, entry) => total + entry.body.length, 0)
  const {
    chatScrollRef,
    anchorSpacerRef,
    scrollChatToBottom,
    primeSubmittedTurnAutoFollow,
    cancelSubmittedTurnAutoFollow,
    handleChatScroll,
    handleChatWheel,
  } = useAgentChatScrollController({
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    conversationEntryCount: input.conversation?.entries.length || 0,
    // Used only to tell "the older page has not arrived yet" from "that message
    // is gone", when a saved scroll position names a turn that is not rendered.
    transcriptMessageIds: input.conversation?.entries.map((entry) => entry.id),
    latestRunId: chat.latestRun?.id || null,
    pendingPromptId: chat.pendingPrompt?.id || null,
    pendingPromptCreatedAt: chat.pendingPrompt?.createdAt || null,
    streamingContentLength,
    noticeCount: chatModelNotices.notices.length,
    isRunningAgent: chat.isRunningAgent,
    // Lot fidelity F-C: stated only when it changes, not on every scroll decision.
    showScrollToBottom: chat.showScrollToBottom,
    onRequestOlderHistory: input.onRequestOlderHistory,
    olderHistoryRemaining: input.historyOlderRemaining,
    dispatch,
  })
  // The running-progress counter is a DISPLAY clock, not a poll: it turns the
  // wall clock into an elapsed label and touches no network. It therefore
  // shares the app's single 1s ticker (V-272) instead of owning a private
  // interval, and unsubscribes the moment no run is in flight.
  const runningProgressClockActive = Boolean(chat.isRunningAgent && chat.pendingPrompt)
  const runningProgressNowMs = useNowMs(1000, { enabled: runningProgressClockActive })
  // Q51: a run re-entered from elsewhere counts from ITS start, on the same shared ticker.
  const watchedRunClockEnabled = Boolean(!chat.isRunningAgent && agentChatRunActivity.isRunning && watchedRunEvidence?.startedAt)
  const watchedRunNowMs = useNowMs(1000, { enabled: watchedRunClockEnabled })
  const watchedRun = resolveAgentChatWatchedRunPresentation({
    evidence: watchedRunEvidence,
    projectionRunId: desktopAgentProjection?.runId,
    projectionRunning: agentChatRunActivity.isRunning,
    lifecycleAttached: chat.isRunningAgent || activeStudioRunRegistry.isActive(activeConversationKey),
    nowMs: watchedRunNowMs,
  })
  useEffect(() => {
    if (!runningProgressClockActive) {
      dispatch({ type: CHAT_RESET })
      return
    }
    const startedAtMs = chat.runningStartedAtMs
    dispatch({
      type: "chat/setRunningProgress",
      elapsedMs: startedAtMs === null ? 0 : Math.max(0, runningProgressNowMs - startedAtMs),
    })
  }, [runningProgressClockActive, chat.runningStartedAtMs, runningProgressNowMs])

  return {
    isReadingSavedModel, hasNoModelOfItsOwn, chatScrollRef, anchorSpacerRef, scrollChatToBottom,
    primeSubmittedTurnAutoFollow, cancelSubmittedTurnAutoFollow, handleChatScroll, handleChatWheel,
    watchedRun,
  }
}
