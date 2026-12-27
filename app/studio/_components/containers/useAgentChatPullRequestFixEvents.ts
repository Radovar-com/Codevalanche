"use client"

import { useLayoutEffect, useRef } from "react"
import { flushStudioPullRequestProposal } from "./studioDurableUiStateClient.ts"
import type { StudioAction } from "@/app/studio/_state/studioReducer"
import { CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT,
  type CodevalancheStudioWatcherFixPullRequestDetail } from "@/app/studio/_components/codevalancheStudioActivityGitModel"
import { consumePendingPullRequestFix, peekPendingPullRequestFix, readPullRequestFixStops } from "@/app/studio/_components/codevalancheStudioPullRequestFixDelivery"

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type PullRequestFixPorts = {
  input: { selectedWorkspace: { id: string }; conversationId: string }
  chat: { agentPrompt: string }
  dispatch: (action: StudioAction) => void
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  chatInputRef: { current: HTMLTextAreaElement | null }
  isCurrent: boolean
  isDraftCurrent: boolean
  modelAuthorityEpoch: string
  waitForPermission: () => Promise<"admitted" | "unavailable" | "still_checking">
  submitFix: (prompt: string) => Promise<boolean>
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

  const { isDraftCurrent } = ports
  useLayoutEffect(() => {
    if (!isDraftCurrent) return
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
      // An input event may already have changed the editor before the next
      // controlled render. Never paste the older snapshot over that edit.
      const editor = chatInputRef.current
      const current = chat.agentPrompt
      if (!editor || editor.value !== current.replace(/\r\n?/g, "\n")) return
      // A watch proposal belongs to this visible composer only. Repeating the
      // request after a failed receipt must not append a second copy.
      if (detail.proposalOnly) {
        if (current) {
          detail.outcome = current === prompt ? "accepted" : "draft_not_empty"
          if (detail.outcome === "accepted") {
            detail.saved = flushStudioPullRequestProposal(input.selectedWorkspace.id, input.conversationId, prompt)
          }
          return
        }
      }
      detail.outcome = "accepted"
      const separator = !current || /\n\r?\n$/.test(current) ? "" : current.endsWith("\n") ? "\n" : "\n\n"
      const next = current + separator + prompt
      dispatch({ type: "chat/setPrompt", prompt: next })
      patchActiveComposerDraft({ body: next })
      if (detail.proposalOnly) {
        detail.saved = flushStudioPullRequestProposal(input.selectedWorkspace.id, input.conversationId, prompt)
      }
      const frame = window.requestAnimationFrame(() => {
        pendingFramesRef.current.delete(frame)
        const textarea = chatInputRef.current
        // The controlled editor already received the paste through dispatch.
        // A later edit (including clearing the box) owns the next frame.
        if (!textarea || textarea !== editor || textarea.value !== next.replace(/\r\n?/g, "\n")) return
        textarea.focus()
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
      })
      pendingFramesRef.current.add(frame)
    }

    window.addEventListener(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, handleActivityPullRequestFix)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, handleActivityPullRequestFix)
  }, [chat.agentPrompt, chatInputRef, dispatch, input.conversationId, input.selectedWorkspace.id, isDraftCurrent, patchActiveComposerDraft])
  const latest = useRef(ports)
  useLayoutEffect(() => { latest.current = ports })
  const { isCurrent, modelAuthorityEpoch } = ports
  const { conversationId, selectedWorkspace: { id: workspaceId } } = input
  useLayoutEffect(() => {
    if (!isCurrent) return
    let active = true
    // A fix is a separate turn. The composer and its saved copy stay editable throughout.
    const stops = () => readPullRequestFixStops(workspaceId, conversationId)
    async function submit(prompt: string, preserveDraft: boolean, atRequest: number, take?: () => boolean) {
      if (!active || stops() !== atRequest) return
      let permission: Awaited<ReturnType<PullRequestFixPorts["waitForPermission"]>>
      try {
        permission = await latest.current.waitForPermission()
      } catch {
        permission = "unavailable"
      }
      if (stops() !== atRequest) return
      if (!active) {
        // A navigation request still has an owner. An immediate request
        // cannot be replayed under the next model selection.
        const current = latest.current
        if (!take && current.input.conversationId === conversationId
          && current.input.selectedWorkspace.id === workspaceId && chatInputRef.current?.form?.isConnected) {
          current.reportFailure()
        }
        return
      }
      if (take && !take()) return
      if (!preserveDraft && latest.current.chat.agentPrompt.trim()) return
      const form = chatInputRef.current?.form
      if (permission !== "admitted" || !form?.isConnected || form.dataset.pullRequestFixReady !== "true") return latest.current.reportFailure()
      try {
        return await latest.current.submitFix(prompt)
      } catch {
        if (active && stops() === atRequest) latest.current.reportFailure()
      }
    }

    // Let the destination commit its restored selection before starting the turn.
    let frame: number | undefined
    queueMicrotask(() => {
      if (!active || !chatInputRef.current?.form) return
      const queued = peekPendingPullRequestFix(workspaceId, conversationId)
      if (!queued) return
      const atRequest = stops()
      frame = window.requestAnimationFrame(() => {
        // A loading render can cancel the frame or replace a permission wait.
        // Only the surviving listener can take this particular request.
        void submit(queued.prompt, queued.preserveDraft, atRequest, () => {
          if (peekPendingPullRequestFix(workspaceId, conversationId) !== queued) return false
          return consumePendingPullRequestFix(workspaceId, conversationId) === queued
        }).finally(() => {
          // A cancelled permission wait can end without taking the envelope.
          // Observe expiry without consuming a replacement or retrying the send.
          peekPendingPullRequestFix(workspaceId, conversationId)
        })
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
      const atRequest = stops()
      detail.submission = submit(prompt, preserveDraft, atRequest).then(accepted =>
        stops() !== atRequest ? "stopped" : accepted === true ? "accepted" : "failed")
    }

    window.addEventListener(CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT, handleWatcherPullRequestFix)
    return () => {
      active = false
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      window.removeEventListener(CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT, handleWatcherPullRequestFix)
    }
  }, [chatInputRef, conversationId, isCurrent, modelAuthorityEpoch, workspaceId])
}
