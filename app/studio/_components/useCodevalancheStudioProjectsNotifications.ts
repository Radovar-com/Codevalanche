"use client"
import { useEffect } from "react"
import { notifyCodevalancheDesktopEvent } from "../../../lib/desktop/codevalancheDesktopNotificationsClient.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import {
  CODEVALANCHE_PROJECTS_NOTIFICATION_START, nextCodevalancheProjectsNotifications,
  type CodevalancheProjectsNotificationState,
} from "./codevalancheStudioProjectsNotificationsModel.ts"

type ProjectNotifications = {
  workspaceId: string; workspaceName?: string | null; coordinatorConversationId: string
  overview: (Pick<ProjectsOverviewView, "tasks" | "ownerQuestions"> & { finishedAt?: string | null }) | null
}

// The project panel and the Studio-lifetime observer see the same requests.
// Keep only occurrence ids and counters, scoped to the current session.
const projects = new Map<string, CodevalancheProjectsNotificationState>()
let scope: string | null = null
export function publishProjectNotifications(input: ProjectNotifications) {
  const current = notificationSessionScope()
  if (scope !== current) {
    projects.clear()
    scope = current
  }
  if (!current || !input.overview) return
  const key = JSON.stringify([input.workspaceId, input.coordinatorConversationId])
  const state = projects.get(key) ?? CODEVALANCHE_PROJECTS_NOTIFICATION_START
  const next = nextCodevalancheProjectsNotifications({ ...input, state })
  projects.set(key, next.state)
  for (const item of next.send) {
    void notifyCodevalancheDesktopEvent({ ...item, workspaceId: input.workspaceId, providerTaskId: item.eventId })
  }
}

// Looking at Studio again frees the two unseen places, not the receipt ids.
function looked() {
  if (document.visibilityState !== "visible") return
  for (const [key, state] of projects) if (state.unseen) projects.set(key, { ...state, unseen: 0 })
}
let watchers = 0
export function watchProjectNotificationFocus() {
  if (typeof document === "undefined") return () => {}
  if (++watchers === 1) {
    window.addEventListener("focus", looked)
    document.addEventListener("visibilitychange", looked)
  }
  return () => {
    if (--watchers) return
    window.removeEventListener("focus", looked)
    document.removeEventListener("visibilitychange", looked)
    projects.clear()
  }
}

export function useCodevalancheStudioProjectsNotifications(input: ProjectNotifications) {
  useEffect(watchProjectNotificationFocus, [])
  const { workspaceId, coordinatorConversationId, overview } = input
  useEffect(() => {
    publishProjectNotifications({ workspaceId, coordinatorConversationId, overview })
  }, [workspaceId, coordinatorConversationId, overview])
}
