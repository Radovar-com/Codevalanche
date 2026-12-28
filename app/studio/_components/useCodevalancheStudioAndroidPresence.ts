"use client"

import { useEffect, useRef, useState } from "react"
import { readAndroidStatus } from "../../../lib/generated/contracts/workspace-routes/android-status.ts"
import { studioRequest } from "@/lib/client-runtime/studioRequest.ts"
import { backgroundDemandHeaders, backgroundRetryMs } from "../../../lib/client-runtime/backgroundDemand.ts"
import {
  CODEVALANCHE_ANDROID_AGENT_MARK_MS,
  CODEVALANCHE_ANDROID_PRESENCE_POLL_MS,
  didCodevalancheAndroidAgentAct,
  isCodevalancheAndroidPresent,
  observeCodevalancheAndroidStatusStream,
  type CodevalancheAndroidPresenceStatus,
} from "./codevalancheStudioAndroidPresence.ts"
import { CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD } from "@/lib/codevalanche/workspace/codevalancheWorkspaceRequestAuthority.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export function buildCodevalancheAndroidDeviceUrl(workspaceId: string, conversationId?: string | null): string {
  const query = new URLSearchParams({
    [CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD]: workspaceId,
    conversationId: conversationId || DRAFT_WORKSPACE_CONVERSATION_ID,
  })
  return `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/android-device", workspaceId)}?${query}`
}

/**
 * The bar's view of the Simulator: whether its button is shown, and whether an
 * agent is using the device now. Every new agent action calls `onAgentAction`
 * (the shell opens the pane). An unreadable answer keeps the last view.
 */
export function useCodevalancheStudioAndroidPresence(input: {
  workspaceId: string | null
  conversationId: string | null
  agentRunning?: boolean
  onAgentAction: () => void
}): { present: boolean; agentUsing: boolean } {
  const [present, setPresent] = useState(false)
  const [agentAt, setAgentAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const onAgentAction = useRef(input.onAgentAction)
  onAgentAction.current = input.onAgentAction
  const running = useRef(input.agentRunning)
  const wake = useRef<(() => void) | null>(null)
  // Keep the observed action counter across a run transition. Resetting it
  // here would silently swallow an action that preceded the live signal.
  useEffect(() => {
    running.current = input.agentRunning
    wake.current?.()
  }, [input.agentRunning])
  useEffect(() => {
    setPresent(false)
    setAgentAt(null)
    if (!input.workspaceId) return
    const url = buildCodevalancheAndroidDeviceUrl(input.workspaceId, input.conversationId)
    let stopped = false
    let seen: number | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let live = false
    let activeRead: AbortController | null = null
    let passiveRead = false

    function schedule(action: () => void, delay = CODEVALANCHE_ANDROID_PRESENCE_POLL_MS) {
      clearTimeout(timer)
      timer = setTimeout(action, delay)
    }

    function observeAction(status: CodevalancheAndroidPresenceStatus) {
      if (didCodevalancheAndroidAgentAct(seen, status.agentSeq)) {
        setAgentAt(Date.now())
        onAgentAction.current()
      }
      seen = status.agentSeq ?? 0
    }

    function stopRead() {
      const previous = activeRead
      activeRead = null
      previous?.abort()
    }

    async function read(background = false) {
      if (stopped || live || activeRead) return
      const controller = new AbortController()
      activeRead = controller
      passiveRead = background
      let inactive = false
      let deferredMs: number | undefined
      try {
        const response = await studioRequest<unknown>(url, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
          ...(background ? { headers: backgroundDemandHeaders } : {}),
        }).catch(() => null)
        if (background) deferredMs = backgroundRetryMs(response?.response)
        if (activeRead !== controller || !response?.ok) return
        const answer = readAndroidStatus(response, response.body)
        if (!answer.ok) return
        const { status } = answer
        inactive = status.phase === "idle" && status.mobileProject === false && !status.agentSeq && !status.agentUsing
        setPresent(isCodevalancheAndroidPresent(status))
        observeAction(status)
      } finally {
        if (activeRead === controller) {
          activeRead = null
          const idle = (inactive || deferredMs !== undefined) && running.current === false
          schedule(() => void read(idle && running.current === false), idle ? deferredMs ?? 60_000 : CODEVALANCHE_ANDROID_PRESENCE_POLL_MS)
        }
      }
    }

    function restoreStatusRead() {
      if (!live) return
      live = false
      clearTimeout(timer)
      void read()
    }

    const stopObserving = observeCodevalancheAndroidStatusStream(url, status => {
      if (stopped) return
      if (status) observeAction(status)
      if (status?.phase !== "running") {
        // A full read restores mobile-project metadata, which frames omit.
        restoreStatusRead()
        return
      }
      if (!live) {
        live = true
        stopRead()
        setPresent(true)
      }
      // A silent stream must not suspend discovery indefinitely.
      schedule(restoreStatusRead)
    })
    function refresh() {
      if (stopped || live || (activeRead && !passiveRead)) return
      // Focus and run transitions take precedence over a deferred probe.
      if (activeRead) stopRead()
      clearTimeout(timer)
      void read()
    }
    wake.current = refresh
    window.addEventListener("focus", refresh)
    void read()
    return () => {
      stopped = true
      wake.current = null
      window.removeEventListener("focus", refresh)
      stopObserving()
      stopRead()
      clearTimeout(timer)
    }
  }, [input.workspaceId, input.conversationId])
  useEffect(() => {
    if (agentAt === null) return
    const left = agentAt + CODEVALANCHE_ANDROID_AGENT_MARK_MS - Date.now()
    if (left <= 0) return
    const timer = setTimeout(() => setNow(Date.now()), left + 50)
    return () => clearTimeout(timer)
  }, [agentAt])
  const agentUsing = agentAt !== null && Math.max(now, Date.now()) - agentAt < CODEVALANCHE_ANDROID_AGENT_MARK_MS
  return { present: present || agentUsing, agentUsing }
}
