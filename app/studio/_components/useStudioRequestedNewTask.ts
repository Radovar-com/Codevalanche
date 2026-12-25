"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, readCodevalancheStudioNewChatRequestedWorkspaceId } from "./codevalancheStudioNewChatEvent.ts"
import { resolveStudioRequestedNewTask, type StudioRequestedNewTask, type StudioSelectedWorkspacePayload } from "./containers/studioConversationResource.ts"

/**
 * "+" shows New task at the press. Waiting for the route and the server kept
 * the previous conversation on screen, with its box still taking the keys: a
 * message typed at once went there, or under the cover and nowhere.
 */
export function useStudioRequestedNewTask(input: {
  serverSelected: StudioSelectedWorkspacePayload | null
  routeConversationId: string | null
  /** Drops whatever conversation the window was opening before the press. */
  onRequested: () => void
}): { showsRequestedNewTask: boolean; endRequestedNewTask: () => void } {
  const { serverSelected, routeConversationId } = input
  const [requested, setRequested] = useState<(StudioRequestedNewTask & { reached: boolean }) | null>(null)
  const requestRef = useRef(0)
  const latestRef = useRef(input)
  useLayoutEffect(() => { latestRef.current = input })
  const state = requested ? resolveStudioRequestedNewTask({
    requested, reached: requested.reached, serverSelected, routeConversationId,
    address: typeof window === "undefined" ? "" : window.location.search,
  }) : null
  useLayoutEffect(() => {
    if (!requested) return
    if (state !== "show") setRequested(null)
    else if (!requested.reached && window.location.search !== requested.address) setRequested({ ...requested, reached: true })
  }, [requested, state, routeConversationId])
  useEffect(() => {
    const onRequested = (event: Event) => {
      const workspaceId = readCodevalancheStudioNewChatRequestedWorkspaceId(event)
      if (!workspaceId || workspaceId !== latestRef.current.serverSelected?.workspace.id) return
      const address = window.location.search
      const request = ++requestRef.current
      // Right after the gesture's own handler, before the next key: the draft
      // it cleared is ready, and no frame shows the old box still open.
      queueMicrotask(() => {
        if (request !== requestRef.current) return
        flushSync(() => {
          setRequested({ workspaceId, address, reached: false })
          latestRef.current.onRequested()
        })
      })
    }
    // Back can return to the address "+" was pressed at before any render saw New task there.
    const onHistoryMove = () => setRequested((current) => current && !current.reached ? { ...current, reached: true } : current)
    window.addEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onRequested)
    window.addEventListener("popstate", onHistoryMove)
    return () => {
      requestRef.current += 1
      window.removeEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onRequested)
      window.removeEventListener("popstate", onHistoryMove)
    }
  }, [])
  return {
    showsRequestedNewTask: state === "show",
    endRequestedNewTask: () => { requestRef.current += 1; setRequested(null) },
  }
}
