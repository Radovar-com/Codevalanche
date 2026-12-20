"use client"

import { useEffect, useSyncExternalStore } from "react"
import { codevalancheStudioBrowserAgentActivity, type CodevalancheBrowserAgentActivity, type CodevalancheBrowserAgentHeldTab } from "./codevalancheStudioBrowserAgentActivity.ts"

const EMPTY_ACTIVITY: readonly CodevalancheBrowserAgentActivity[] = Object.freeze([])
const serverSnapshot = () => EMPTY_ACTIVITY
const EMPTY_HELD_TABS: readonly CodevalancheBrowserAgentHeldTab[] = Object.freeze([])
const serverHeldTabs = () => EMPTY_HELD_TABS

export function useCodevalancheStudioBrowserAgentActivity() {
  return useSyncExternalStore(codevalancheStudioBrowserAgentActivity.subscribe, codevalancheStudioBrowserAgentActivity.getSnapshot, serverSnapshot)
}

/** Tab 6, badge 8: the tabs the person took over. Only the app's bottom band changes this, never the page. */
export function useCodevalancheStudioBrowserAgentHeldTabs(): readonly CodevalancheBrowserAgentHeldTab[] {
  return useSyncExternalStore(codevalancheStudioBrowserAgentActivity.subscribe, codevalancheStudioBrowserAgentActivity.getHeldTabs, serverHeldTabs)
}

export function takeOverCodevalancheStudioBrowserTab(workspaceId: string, tabId: string): void {
  codevalancheStudioBrowserAgentActivity.takeOver(workspaceId, tabId)
}

export function giveBackCodevalancheStudioBrowserTab(tabId: string): void {
  codevalancheStudioBrowserAgentActivity.giveBack(tabId)
}

/** Consent names a run, not a tab. Never guess from the page's origin or the foreground tab. */
export function isCodevalancheBrowserAgentWaiting(activity: CodevalancheBrowserAgentActivity, activities: readonly CodevalancheBrowserAgentActivity[], waitingRunIds: readonly string[]): boolean {
  return waitingRunIds.includes(activity.runId)
    && activities.filter(entry => entry.workspaceId === activity.workspaceId && entry.runId === activity.runId).length === 1
}

type TabFocus = Pick<CodevalancheBrowserAgentActivity, "workspaceId" | "conversationId" | "tabId">
let pendingFocus: TabFocus | null = null
let focusExpiry: ReturnType<typeof setTimeout> | null = null
const focusListeners = new Set<() => void>()
const readFocus = () => pendingFocus
const noFocus = () => null
const subscribeFocus = (listener: () => void) => { focusListeners.add(listener); return () => { focusListeners.delete(listener) } }

export function requestCodevalancheStudioBrowserAgentTabFocus(activity: TabFocus): void {
  if (focusExpiry !== null) clearTimeout(focusExpiry)
  pendingFocus = { workspaceId: activity.workspaceId, conversationId: activity.conversationId, tabId: activity.tabId }
  focusExpiry = setTimeout(() => { pendingFocus = null; focusExpiry = null; for (const listener of focusListeners) listener() }, 30_000)
  for (const listener of focusListeners) listener()
}

export function readCodevalancheStudioBrowserAgentTabFocus(): TabFocus | null { return pendingFocus }

/** Select only the recorded tab after its actual conversation's panel mounts. No URL/open fallback. */
export function useCodevalancheStudioBrowserAgentTabFocus(input: {
  workspaceId: string
  conversationId: string | null
  tabs: readonly { id: string }[]
  selectTab: (tabId: string) => void
}): void {
  const focus = useSyncExternalStore(subscribeFocus, readFocus, noFocus)
  useEffect(() => {
    if (!focus || focus.workspaceId !== input.workspaceId || focus.conversationId !== input.conversationId) return
    if (!input.tabs.some(tab => tab.id === focus.tabId)) return
    pendingFocus = null
    if (focusExpiry !== null) clearTimeout(focusExpiry)
    focusExpiry = null
    input.selectTab(focus.tabId)
    for (const listener of focusListeners) listener()
  }, [focus, input.workspaceId, input.conversationId, input.tabs, input.selectTab])
}
