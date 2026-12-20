"use client"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import {
  getCodevalancheSessionSnapshot,
  getCodevalancheSessionServerSnapshot,
  subscribeToCodevalancheSession,
} from "@/lib/codevalanche/session/codevalancheSessionStore"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { hasCodevalancheStudioConversationRunLive } from "./codevalancheStudioEmbeddedBrowserRunLive"
import { buildStudioChatConversationKey } from "./containers/studioConversationChatState"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"
import {
  hasCodevalancheRunningWorkStreamSnapshot,
  refreshCodevalancheRunningWork,
  runningWorkStreamEnabled,
  useCodevalancheRunningWorkWorkspaceLive,
} from "./useCodevalancheRunningWork"

/** The worker reads native liveness. A local start can open it before admission,
 * and its end waits for a one-off confirmation only until the stream is established. */
export function useCodevalancheEmbeddedBrowserRunLive(input: {
  subject: { tenantId: string; userId: string }
  workspaceId: string | null
  conversationTransientStates: Readonly<Record<string, StudioConversationTransientState>>
}): boolean {
  const { session } = useSyncExternalStore(subscribeToCodevalancheSession, getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot)
  const sessionScope = session?.tenantId === input.subject.tenantId && session.userId === input.subject.userId
    ? notificationSessionScope()
    : null
  const workspaceId = sessionScope ? input.workspaceId : null
  const nativeLive = useCodevalancheRunningWorkWorkspaceLive(workspaceId)
  const conversationLive = workspaceId !== null && hasCodevalancheStudioConversationRunLive(
    input.conversationTransientStates, buildStudioChatConversationKey(workspaceId, ""),
  )

  const previous = useRef<{ workspaceId: string | null; sessionScope: string | null; conversationLive: boolean } | null>(null)
  const [confirming, setConfirming] = useState<{ workspaceId: string; sessionScope: string } | null>(null)
  useEffect(() => {
    const before = previous.current
    previous.current = { workspaceId, sessionScope, conversationLive }
    if (!workspaceId || !sessionScope || conversationLive || !before?.conversationLive
      || before.workspaceId !== workspaceId || before.sessionScope !== sessionScope) return
    if (runningWorkStreamEnabled && hasCodevalancheRunningWorkStreamSnapshot(sessionScope)) return
    const confirmation = { workspaceId, sessionScope }
    setConfirming(confirmation)
    void refreshCodevalancheRunningWork().finally(() => {
      setConfirming(current => current === confirmation ? null : current)
    })
  }, [workspaceId, sessionScope, conversationLive])

  const confirmationPending = confirming !== null
    && confirming.workspaceId === workspaceId && confirming.sessionScope === sessionScope
  return conversationLive || nativeLive || confirmationPending
}
