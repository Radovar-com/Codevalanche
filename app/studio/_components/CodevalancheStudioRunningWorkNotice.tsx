"use client"

import { playLaunchOnce, soundSkipped, setVisibleSoundTarget, watchDesktopSoundPolicy } from "../../../lib/desktop/notifications/desktopSounds.ts"
import { useEffect } from "react"
import { observeBackgroundRunNotices } from "./runningWorkBackgroundNotices.ts"
import { observeRunningWorkResults } from "./runningWorkResultNotifications.ts"
import {
  CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS,
  useCodevalancheRunningWork,
} from "./useCodevalancheRunningWork"
import { useCodevalancheRunningWorkPowerClaims } from "./useCodevalancheDesktopPowerActivity"

const runningFields = ["runId", "origin", "liveness"] as const

// Kept as a headless Studio-lifetime subscriber. Tasks and their own chats
// show attention; background runs must never add a global banner or shift UI.
// Existing mounts keep their props so shell navigation remains independent.
export type CodevalancheStudioRunningWorkNoticeProps = {
  currentWorkspaceId?: string | null
  currentConversationId?: string | null
  onOpenRun?: (target: { workspaceId: string; conversationId: string; runId: string }) => void
}

export function CodevalancheStudioRunningWorkNotice(_input: CodevalancheStudioRunningWorkNoticeProps) {
  useEffect(() => {
    const stop = watchDesktopSoundPolicy()
    void playLaunchOnce().catch(soundSkipped)
    return stop
  }, [])
  useEffect(() => {
    const { currentWorkspaceId, currentConversationId } = _input
    setVisibleSoundTarget(currentWorkspaceId && currentConversationId
      ? { workspaceId: currentWorkspaceId, conversationId: currentConversationId } : null)
    return () => setVisibleSoundTarget(null)
  }, [_input.currentWorkspaceId, _input.currentConversationId])
  useEffect(observeRunningWorkResults, [])
  useEffect(observeBackgroundRunNotices, [])
  const running = useCodevalancheRunningWork({ fields: runningFields, pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS })
  useCodevalancheRunningWorkPowerClaims({ items: running.items, refresh: running.refresh })
  return null
}
