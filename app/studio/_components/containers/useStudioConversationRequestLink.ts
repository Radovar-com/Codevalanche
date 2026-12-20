"use client"

import { useContext, useEffect, useState } from "react"
import { readNativeRequestRunId } from "@/lib/agent/codevalancheAgentHumanRequestOccurrence.ts"
import { CodevalancheStudioCompanionSuppressedContext } from "../codevalancheStudioCompanionSuppression.ts"
import { followCodevalancheStudioRequestAnchor, studioRequestAnchorId } from "../codevalancheStudioRequestAnchor.ts"

/** Restore and reveal the linked request when this conversation opens directly. */
export function useStudioConversationRequestLink(workspaceId: string, conversationId: string, readOnly: boolean) {
  const nestedChat = useContext(CodevalancheStudioCompanionSuppressedContext)
  const [link, setLink] = useState<{ workspaceId: string; conversationId: string; runId: string | null } | null>(null)

  useEffect(() => {
    if (nestedChat || readOnly) return
    let cancelAnchor: (() => void) | undefined
    const update = () => {
      cancelAnchor?.()
      cancelAnchor = undefined
      const query = new URLSearchParams(window.location.search)
      const prefix = studioRequestAnchorId("")
      let anchor = ""
      try { anchor = decodeURIComponent(window.location.hash.slice(1)) } catch { /* malformed URL hash */ }
      const requestEventRef = query.get("workspaceId") === workspaceId && query.get("conversationId") === conversationId
        && anchor.startsWith(prefix) ? anchor.slice(prefix.length) : ""
      setLink(requestEventRef ? { workspaceId, conversationId, runId: readNativeRequestRunId(requestEventRef) } : null)
      if (requestEventRef) cancelAnchor = followCodevalancheStudioRequestAnchor({ workspaceId, conversationId, requestEventRef })
    }
    update()
    window.addEventListener("hashchange", update)
    return () => { cancelAnchor?.(); window.removeEventListener("hashchange", update) }
  }, [workspaceId, conversationId, nestedChat, readOnly])

  return !nestedChat && !readOnly && link?.workspaceId === workspaceId && link.conversationId === conversationId ? link.runId : null
}
