"use client"

import { useEffect, useRef } from "react"
import { holdCodevalancheTranscriptSearchRequest } from "./revealRequest.ts"
import type { StudioConversationHistoryStatus } from "../containers/studioConversationResource.ts"

export function useStudioTranscriptSearchTarget({
  workspaceId, conversationId, messageId, entries, olderRemaining, historyStatus, requestOlder,
}: {
  workspaceId: string | null
  conversationId: string | null
  messageId: string | null
  entries: readonly { id: string }[] | undefined
  olderRemaining: number
  historyStatus: StudioConversationHistoryStatus
  requestOlder: () => void
}) {
  const key = workspaceId && conversationId && messageId ? JSON.stringify([workspaceId, conversationId, messageId]) : null
  const progress = useRef<{ key: string; requestedBefore?: string } | null>(null)
  const targetLoaded = !!messageId && entries?.some((entry) => entry.id === messageId)
  useEffect(() => {
    if (!targetLoaded || !workspaceId || !conversationId || !messageId) return
    const matchesRoute = (url: URL) => url.searchParams.get("workspaceId") === workspaceId
      && url.searchParams.get("conversationId") === conversationId
      && url.searchParams.get("messageId") === messageId
    const isCurrent = () => typeof window === "undefined" || matchesRoute(new URL(window.location.href))
    if (!isCurrent()) return
    let landed = false
    let active = true
    const release = holdCodevalancheTranscriptSearchRequest({
      conversationKey: conversationId, workspaceId, messageId, intent: "search",
      isCurrent: () => active && !landed && isCurrent(),
      onLanded: () => {
        if (!active || landed || !isCurrent()) return
        landed = true
        if (typeof window === "undefined") return
        const url = new URL(window.location.href)
        url.searchParams.delete("messageId")
        window.history.replaceState(null, "", url)
      },
    })
    return () => {
      active = false
      release()
    }
  }, [targetLoaded, workspaceId, conversationId, messageId])

  useEffect(() => {
    if (!key || !workspaceId || !conversationId || !messageId) {
      progress.current = null
      return
    }
    if (progress.current?.key !== key) progress.current = { key }
    if (targetLoaded) return
    const oldestId = entries?.[0]?.id
    // Continue only when the previous page advanced the cursor. An unchanged
    // or failed response is left to the existing history retry controls.
    if (historyStatus === "partial" && olderRemaining > 0 && oldestId && oldestId !== progress.current.requestedBefore) {
      progress.current.requestedBefore = oldestId
      requestOlder()
    }
  }, [key, workspaceId, conversationId, messageId, entries, olderRemaining, historyStatus, requestOlder, targetLoaded])
}
