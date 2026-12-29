"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import type { StudioAction, StudioChatState } from "@/app/studio/_state/studioReducer"

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>

/**
 * W6-TRAY (item 22): Quick Ask text for the composer that is ON SCREEN.
 *
 * When the Studio already shows a new-conversation draft of the project the
 * text belongs to, that composer is mounted and will not re-read its stored
 * draft, so the text is handed to it here instead. It goes through the
 * composer's own form, like the pull-request watcher's fix: the same model,
 * permissions and queue admission as a typed message.
 *
 * Never glued and sent: when the person already has words, files or references in that
 * composer, the Quick Ask text is added after them and NOTHING is sent — they
 * see both and press Send themselves.
 */
const CODEVALANCHE_STUDIO_QUICK_ASK_COMPOSER_EVENT = "codevalanche-studio-quick-ask-composer"

export type CodevalancheStudioQuickAskComposerDetail = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly prompt: string
  /** Put the words in the box and leave sending to the person (a start page's suggestion). */
  readonly fillOnly?: boolean
  outcome?: "sent" | "added_to_draft"
}

/** Returns the outcome, or null when no composer of that conversation is on screen. */
export function dispatchCodevalancheStudioQuickAskComposer(
  detail: Omit<CodevalancheStudioQuickAskComposerDetail, "outcome">,
): CodevalancheStudioQuickAskComposerDetail["outcome"] | null {
  if (typeof window === "undefined") return null
  const carried: CodevalancheStudioQuickAskComposerDetail = { ...detail }
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_QUICK_ASK_COMPOSER_EVENT, { detail: carried }))
  return carried.outcome ?? null
}

export function useAgentChatQuickAskEvent(ports: {
  input: { selectedWorkspace: { id: string }; conversationId: string }
  chat: Pick<StudioChatState, "agentPrompt" | "pendingChatAttachments" | "composerReferences">
  dispatch: (action: StudioAction) => void
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  chatInputRef: { current: HTMLTextAreaElement | null }
}) {
  const { input, chat, dispatch, patchActiveComposerDraft, chatInputRef } = ports
  const hasContext = chat.pendingChatAttachments.length > 0 || chat.composerReferences.length > 0
  const pendingFramesRef = useRef(new Set<number>())
  // A file or reference added before the next frame needs a fresh Send.
  useLayoutEffect(() => {
    const pendingFrames = pendingFramesRef.current
    return () => {
      for (const frame of pendingFrames) window.cancelAnimationFrame(frame)
      pendingFrames.clear()
    }
  }, [hasContext, input.conversationId, input.selectedWorkspace.id])

  useEffect(() => {
    function handleQuickAsk(event: Event) {
      const detail = (event as CustomEvent<CodevalancheStudioQuickAskComposerDetail>).detail
      if (!detail || detail.outcome) return
      if (detail.workspaceId !== input.selectedWorkspace.id || detail.conversationId !== input.conversationId) return
      if (typeof detail.prompt !== "string" || detail.prompt.trim().length === 0) return
      const textarea = chatInputRef.current
      if (!textarea?.form) return
      // One inbox drain can deliver several questions before React renders again.
      const current = textarea.value || chat.agentPrompt
      const send = !detail.fillOnly && !hasContext && current.trim().length === 0
      const next = current.trim().length === 0 ? detail.prompt : `${current}\n\n${detail.prompt}`
      detail.outcome = send ? "sent" : "added_to_draft"
      textarea.value = next
      const staged = textarea.value
      dispatch({ type: "chat/setPrompt", prompt: next })
      patchActiveComposerDraft({ body: next })
      const frame = window.requestAnimationFrame(() => {
        pendingFramesRef.current.delete(frame)
        // A later question or a correction now owns the box.
        if (chatInputRef.current !== textarea || textarea.value !== staged) return
        textarea.focus()
        textarea.setSelectionRange(staged.length, staged.length)
        if (send) textarea.form?.requestSubmit()
      })
      pendingFramesRef.current.add(frame)
    }

    window.addEventListener(CODEVALANCHE_STUDIO_QUICK_ASK_COMPOSER_EVENT, handleQuickAsk)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_QUICK_ASK_COMPOSER_EVENT, handleQuickAsk)
  }, [chat.agentPrompt, chatInputRef, dispatch, hasContext, input.conversationId, input.selectedWorkspace.id, patchActiveComposerDraft])
}
