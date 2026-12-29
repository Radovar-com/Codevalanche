"use client"
import { useEffect } from "react"
import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import { notifyCodevalancheDesktopEvent } from "../../../lib/desktop/codevalancheDesktopNotificationsClient.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import {
  CODEVALANCHE_PROJECTS_NOTIFICATION_START, nextCodevalancheProjectsNotifications, nextCodevalancheRunningWorkNotifications,
  type CodevalancheProjectsNotification, type CodevalancheProjectsNotificationState,
} from "./codevalancheStudioProjectsNotificationsModel.ts"

type ProjectNotifications = {
  workspaceId: string; workspaceName?: string | null; coordinatorConversationId: string
  overview: Parameters<typeof nextCodevalancheProjectsNotifications>[0]["overview"]
}

// The project panel and the Studio-lifetime observer see the same requests.
// Keep only occurrence ids and counters, scoped to the current session.
const projects = new Map<string, CodevalancheProjectsNotificationState["seen"]>()
/** The same per project for the running work list; null until its first answer. */
let listed: Map<string, CodevalancheProjectsNotificationState["seen"]> | null = null
/** What a project sent since the person last looked, from either source, and every request sent once. */
const unseen = new Map<string, number>()
const announced = new Set<string>()
const announcedLimit = 512
let scope: string | null = null

function forget() {
  projects.clear()
  unseen.clear()
  announced.clear()
  listed = null
}

function currentScope() {
  const current = notificationSessionScope()
  if (scope !== current) forget()
  return scope = current
}

function send(workspaceId: string, next: { state: CodevalancheProjectsNotificationState; send: CodevalancheProjectsNotification[] }) {
  unseen.set(workspaceId, next.state.unseen)
  for (const item of next.send) {
    announced.add(item.eventId)
    if (announced.size > announcedLimit) announced.delete(announced.values().next().value!)
    void notifyCodevalancheDesktopEvent({
      ...item, workspaceId, providerTaskId: item.eventId,
      soundStillRelevant: () => !!listed?.get(workspaceId)?.has(item.eventId) ||
        [...projects].some(([key, ids]) => key.startsWith("[" + JSON.stringify(workspaceId) + ",") && ids?.has(item.eventId)),
    })
  }
  return next.state.seen
}

export function publishProjectNotifications(input: ProjectNotifications) {
  if (!currentScope() || !input.overview) return
  const key = JSON.stringify([input.workspaceId, input.coordinatorConversationId])
  const state = { seen: projects.get(key) ?? CODEVALANCHE_PROJECTS_NOTIFICATION_START.seen, unseen: unseen.get(input.workspaceId) ?? CODEVALANCHE_PROJECTS_NOTIFICATION_START.unseen }
  projects.set(key, send(input.workspaceId, nextCodevalancheProjectsNotifications({ ...input, state, announced })))
}

/** Every confirmed answer of the running work list: an agent that waits is announced whichever project is open. */
export function publishRunningWorkNotifications(items: readonly CodevalancheRunningWorkItem[]) {
  if (!currentScope()) return
  const before = listed
  const byProject = new Map<string, CodevalancheRunningWorkItem[]>()
  for (const item of items) if (item.workspaceId && item.needsAttention) byProject.set(item.workspaceId, [...byProject.get(item.workspaceId) ?? [], item])
  listed = new Map([...byProject].map(([workspaceId, waiting]) => {
    const state = { seen: before && (before.get(workspaceId) ?? new Set<string>()), unseen: unseen.get(workspaceId) ?? 0 }
    return [workspaceId, send(workspaceId, nextCodevalancheRunningWorkNotifications({ state, items: waiting, announced }))]
  }))
}

// Looking at Studio again frees the two unseen places, not the receipt ids.
function looked() {
  if (document.visibilityState !== "visible") return
  unseen.clear()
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
    forget()
  }
}

export function useCodevalancheStudioProjectsNotifications(input: ProjectNotifications) {
  useEffect(watchProjectNotificationFocus, [])
  const { workspaceId, coordinatorConversationId, overview } = input
  useEffect(() => {
    publishProjectNotifications({ workspaceId, coordinatorConversationId, overview })
  }, [workspaceId, coordinatorConversationId, overview])
}
