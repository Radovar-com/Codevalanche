"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import { flushStudioPullRequestProposal } from "./studioDurableUiStateClient.ts"
import type { StudioAction } from "@/app/studio/_state/studioReducer"
import { CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT,
  type CodevalancheStudioWatcherFixPullRequestDetail } from "@/app/studio/_components/codevalancheStudioActivityGitModel"
import { consumePendingPullRequestFix, readPullRequestFixStops } from "@/app/studio/_components/codevalancheStudioPullRequestFixDelivery"

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type PullRequestFixPorts = {
  input: { selectedWorkspace: { id: string }; conversationId: string }
  chat: { agentPrompt: string }
  dispatch: (action: StudioAction) => void
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  chatInputRef: { current: HTMLTextAreaElement | null }
  isCurrent: boolean
  modelAuthorityEpoch: string
  waitForPermission: () => Promise<"admitted" | "unavailable" | "still_checking">
  submitFix: (prompt: string) => Promise<void>
  reportFailure: () => void
}

/** Owns the Activity paste and Watcher submit listeners for the current chat. */
export function useAgentChatPullRequestFixEvents(ports: PullRequestFixPorts) {
  const { input, chat, dispatch, patchActiveComposerDraft, chatInputRef } = ports
  const pendingFramesRef = useRef(new Set<number>())
  useLayoutEffect(() => {
    const pendingFrames = pendingFramesRef.current
    return () => {
      for (const frame of pendingFrames) window.cancelAnimationFrame(frame)
      pendingFrames.clear()
    }
  }, [input.conversationId, input.selectedWorkspace.id])

  useEffect(() => {
    function handleActivityPullRequestFix(event: Event) {
      const detail = (event as CustomEvent<{
        workspaceId?: unknown
        conversationId?: unknown
        prompt?: unknown
        proposalOnly?: boolean
        saved?: Promise<boolean>
        outcome?: "accepted" | "draft_not_empty"
      }>).detail
      if (detail?.workspaceId !== input.selectedWorkspace.id || typeof detail.prompt !== "string") return
      // Like the watcher path below: only the conversation on screen takes the
      // paste. The side chat's composer for the same workspace used to append
      // it too, into another conversation's draft.
      if (typeof detail.conversationId !== "string" || detail.conversationId !== input.conversationId) return
      const prompt = detail.prompt.trim()
      if (!prompt) return
      if (detail.outcome) return
      // A watch proposal belongs to this visible composer only. Repeating the
      // request after a failed receipt must not append a second copy.
      if (detail.proposalOnly) {
        const textarea = chatInputRef.current
        if (!textarea) return
        if (chat.agentPrompt || textarea.value) {
          detail.outcome = chat.agentPrompt === prompt && textarea.value === prompt ? "accepted" : "draft_not_empty"
          if (detail.outcome === "accepted") {
            detail.saved = flushStudioPullRequestProposal(input.selectedWorkspace.id, input.conversationId, prompt)
          }
          return
        }
      }
      detail.outcome = "accepted"
      const current = chat.agentPrompt.trimEnd()
      const next = current ? `${current}\n\n${prompt}` : prompt
      dispatch({ type: "chat/setPrompt", prompt: next })
      patchActiveComposerDraft({ body: next })
      if (detail.proposalOnly) {
        detail.saved = flushStudioPullRequestProposal(input.selectedWorkspace.id, input.conversationId, prompt)
      }
      const frame = window.requestAnimationFrame(() => {
        pendingFramesRef.current.delete(frame)
        const textarea = chatInputRef.current
        if (!textarea || (detail.proposalOnly && textarea.value && textarea.value !== next)) return
        textarea.value = next
        textarea.focus()
        textarea.setSelectionRange(next.length, next.length)
      })
      pendingFramesRef.current.add(frame)
    }

    window.addEventListener(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, handleActivityPullRequestFix)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, handleActivityPullRequestFix)
  }, [chat.agentPrompt, chatInputRef, dispatch, input.conversationId, input.selectedWorkspace.id, patchActiveComposerDraft])
  const latest = useRef(ports)
  useLayoutEffect(() => { latest.current = ports })
  const { isCurrent, modelAuthorityEpoch } = ports
  const { conversationId, selectedWorkspace: { id: workspaceId } } = input
  useLayoutEffect(() => {
    if (!isCurrent) return
    let active = true
    // A fix is a separate turn. The composer and its saved copy stay editable throughout.
    const stops = () => readPullRequestFixStops(workspaceId, conversationId)
    async function submit(prompt: string, preserveDraft: boolean, atRequest: number) {
      if (!active || stops() !== atRequest) return
      try {
        const permission = await latest.current.waitForPermission()
        if (!active || stops() !== atRequest || (!preserveDraft && latest.current.chat.agentPrompt.trim())) return
        const form = chatInputRef.current?.form
        if (permission !== "admitted" || !form?.isConnected || form.dataset.pullRequestFixReady !== "true") return latest.current.reportFailure()
        await latest.current.submitFix(prompt)
      } catch {
        if (active) latest.current.reportFailure()
      }
    }

    // Let the destination commit its restored selection before starting the turn.
    let frame: number | undefined
    queueMicrotask(() => {
      if (!active || !chatInputRef.current?.form) return
      const queued = consumePendingPullRequestFix(workspaceId, conversationId)
      if (!queued) return
      const atRequest = stops()
      frame = window.requestAnimationFrame(() => {
        void submit(queued.prompt, queued.preserveDraft, atRequest)
      })
    })

    function handleWatcherPullRequestFix(event: Event) {
      const detail = (event as CustomEvent<CodevalancheStudioWatcherFixPullRequestDetail>).detail
      if (detail?.workspaceId !== workspaceId || typeof detail.prompt !== "string") return
      if (typeof detail.conversationId !== "string" || detail.conversationId !== conversationId) return
      const prompt = detail.prompt.trim()
      if (!prompt) return
      if (detail.outcome) return
      const preserveDraft = detail.preserveDraft === true
      if (latest.current.chat.agentPrompt.trim() && !preserveDraft) {
        detail.outcome = "refused_draft_not_empty"
        return
      }
      if (!chatInputRef.current?.form) return
      detail.outcome = "accepted"
      void submit(prompt, preserveDraft, stops())
    }

    window.addEventListener(CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT, handleWatcherPullRequestFix)
    return () => {
      active = false
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      window.removeEventListener(CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT, handleWatcherPullRequestFix)
    }
  }, [chatInputRef, conversationId, isCurrent, modelAuthorityEpoch, workspaceId])
}
