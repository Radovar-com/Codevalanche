"use client"

import { useCallback, useEffect, useMemo, useRef } from "react"
import { useStableValue } from "@/hooks/useStableValue"
import type { CodevalancheRunModelChoice } from "@/lib/ai/codevalancheProviderContracts"
import type { StudioAction } from "@/app/studio/_state/studioReducer"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { listenForCoordinatorMemoryPrompt } from "./codevalancheMemoryPrompt"


/**
 * Moved out of AgentChatContainer (3 Dec 2026, chat split C): the side panel's
 * stable selection, its two pinned callbacks, the coordinator memory prompt
 * listener and the panel element itself. Called at the same place in the
 * container, so React sees the same hooks in the same order.
 */
export function useAgentChatSidePanel(ports: {
  input: AgentChatContainerProps
  chat: { agentPrompt: string; selectedChatModelId?: string }
  dispatch: (action: StudioAction) => void
  patchActiveComposerDraft: ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>["patchActiveComposerDraft"]
  chatInputRef: { current: HTMLTextAreaElement | null }
  handleSubmitPreviewEvidencePrompt: ReturnType<typeof import("./agentChatPreviewAnnotationActions").createAgentChatPreviewAnnotationActions>["handleSubmitPreviewEvidencePrompt"]
  nativePermissionAdmission: ReturnType<typeof import("./useAgentChatNativePermissionState").useAgentChatNativePermissionPreference>["nativePermissionAdmission"]
  modelAuthorityIdentity: string
  isActiveConversationChatStateCurrent: boolean
  hasCurrentModelAuthority: () => boolean
  selectedRunModelChoice: CodevalancheRunModelChoice | undefined
  /** The selected model reads images (a local model with its vision adapter). */
  selectedModelSeesImages?: boolean
  /** True on an Antigravity conversation (consumer terms): page comments go into the composer, never as a composed turn. */
  pageCommentsToComposer: boolean
}) {
  const { input, chat, dispatch, patchActiveComposerDraft, chatInputRef, handleSubmitPreviewEvidencePrompt, nativePermissionAdmission,
    modelAuthorityIdentity, isActiveConversationChatStateCurrent, hasCurrentModelAuthority, selectedRunModelChoice, selectedModelSeesImages } = ports
  const handleAddTerminalSelectionToChat = useCallback((prompt: string) => {
    const terminalPrompt = prompt.trim()
    if (!terminalPrompt) return
    // A report may arrive before the last keystroke has reached the state, or
    // directly before the user switches conversations. Write only to this editor.
    const textarea = chatInputRef.current
    const current = textarea?.value ?? chat.agentPrompt
    const next = current ? `${current}\n\n${terminalPrompt}` : terminalPrompt
    if (textarea) textarea.value = next
    dispatch({ type: "chat/setPrompt", prompt: next })
    patchActiveComposerDraft({ body: next })
    window.requestAnimationFrame(() => {
      if (!textarea?.isConnected || chatInputRef.current !== textarea || textarea.value !== next) return
      textarea.focus()
      textarea.setSelectionRange(next.length, next.length)
    })
  }, [chat.agentPrompt, chatInputRef, dispatch, patchActiveComposerDraft])

  // SELECTOR PER CONVERSATION AND PER RESOURCE (Lot 7A.2).
  //
  // The side panel arrives as a render prop, so invoking it during render
  // rebuilt the whole files/preview/inspector subtree on every commit of this
  // container -- measured at one rebuild per streamed chunk, and `?? []` minted
  // a fresh activity array each time so nothing downstream could bail out
  // either. The five values the panel actually depends on become ONE
  // structurally-compared selection, and the two callbacks are pinned to a
  // latest-value ref so they stop changing identity with the composer's text.
  // A chunk that changes none of them now produces the same element, and React
  // skips the subtree instead of re-rendering it.
  const latestSidePanelCallbacksRef = useRef({
    handleSubmitPreviewEvidencePrompt,
    handleAddTerminalSelectionToChat,
  })
  latestSidePanelCallbacksRef.current = {
    handleSubmitPreviewEvidencePrompt,
    handleAddTerminalSelectionToChat,
  }
  const onSubmitPreviewEvidencePrompt = useCallback(
    // Lot C — C4: first wait (bounded) for the permission profile, as a person waits for
    // the composer's Send; then the LATEST handler decides, with the profile that arrived.
    async (prompt: string, attachments?: File[]) => {
      await nativePermissionAdmission.wait()
      return latestSidePanelCallbacksRef.current.handleSubmitPreviewEvidencePrompt(prompt, attachments)
    },
    [nativePermissionAdmission],
  )
  useEffect(() => {
    let active = true
    const stop = listenForCoordinatorMemoryPrompt({
      workspaceId: input.selectedWorkspace.id,
      conversationId: input.conversationId,
      submit: async (prompt) => {
        await nativePermissionAdmission.wait()
        if (!active) return false
        return latestSidePanelCallbacksRef.current.handleSubmitPreviewEvidencePrompt(prompt)
      },
    })
    return () => { active = false; stop() }
  }, [input.selectedWorkspace.id, input.conversationId, nativePermissionAdmission])
  const onAddTerminalSelectionToChat = useCallback(
    (prompt: string) => latestSidePanelCallbacksRef.current.handleAddTerminalSelectionToChat(prompt),
    [],
  )
  const sidePanelSelection = useStableValue({
    onSubmitPreviewEvidencePrompt,
    onAddTerminalSelectionToChat,
    pageCommentsToComposer: ports.pageCommentsToComposer,
    currentModelSelection: { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
      authorityIdentity: modelAuthorityIdentity, isCurrent: isActiveConversationChatStateCurrent && hasCurrentModelAuthority(),
      modelId: chat.selectedChatModelId ?? null, modelChoice: selectedRunModelChoice ?? null,
      ...(selectedModelSeesImages ? { seesImages: true } : {}) },
  })
  // Held in a local so the memo's dependency is the render prop itself: the
  // shell passes an inline arrow, so a SHELL render legitimately invalidates
  // this, which is exactly when the panel's own inputs may have moved.
  const renderSidePanel = input.children
  const sidePanelContent = useMemo(
    () => renderSidePanel(sidePanelSelection),
    [renderSidePanel, sidePanelSelection],
  )
  // A maximized pane covers the conversation, which stays mounted (its state and scroll survive).
  const isSidePanelExpanded = Boolean(sidePanelContent) && input.sidePanelOpen === true && input.sidePanelExpanded === true
  return { sidePanelContent, isSidePanelExpanded }
}
