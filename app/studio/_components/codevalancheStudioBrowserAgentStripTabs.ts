import type { CodevalancheUserBrowserTab } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { codevalancheStudioBrowserAgentActivity, type CodevalancheBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import { isCodevalancheBrowserAgentWaiting, requestCodevalancheStudioBrowserAgentTabFocus, useCodevalancheStudioBrowserAgentActivity, useCodevalancheStudioBrowserAgentTabFocus } from "./useCodevalancheStudioBrowserAgentActivity"

/** Foreign tabs belong in the strip only. Page surfaces and browser commands
 * continue to use the current conversation's own tabs and native owner. */
export function buildCodevalancheStudioBrowserAgentStripTabs(input: {
  workspaceId: string
  scope: string
  tabs: readonly CodevalancheUserBrowserTab[]
  activities: readonly CodevalancheBrowserAgentActivity[]
  waitingRunIds: readonly string[]
  pool: {
    readTab: (tabId: string) => { tab: CodevalancheUserBrowserTab; workspaceId: string; scope: string } | null
    closeTab: (tabId: string) => void
  }
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onOpenBrowserAgent?: (activity: CodevalancheBrowserAgentActivity) => void
}) {
  const tabs = [...input.tabs]
  const seen = new Set(tabs.map(tab => tab.id))
  const foreign = new Map<string, CodevalancheBrowserAgentActivity>()
  if (input.onOpenBrowserAgent) for (const activity of input.activities) {
    if (activity.workspaceId !== input.workspaceId || seen.has(activity.tabId)) continue
    if (!activity.conversationId) continue
    if (activity.status === "idle" && !activity.openedBy
      && !isCodevalancheBrowserAgentWaiting(activity, input.activities, input.waitingRunIds)) continue
    const record = input.pool.readTab(activity.tabId)
    if (!record || record.workspaceId !== input.workspaceId || record.scope === input.scope) continue
    tabs.push(record.tab)
    seen.add(record.tab.id)
    foreign.set(record.tab.id, activity)
  }
  return {
    tabs,
    onSelectTab(tabId: string) {
      const activity = foreign.get(tabId)
      if (!activity) { input.onSelectTab(tabId); return }
      requestCodevalancheStudioBrowserAgentTabFocus(activity)
      input.onOpenBrowserAgent?.(activity)
    },
    onCloseTab(tabId: string) {
      if (!foreign.has(tabId)) { input.onCloseTab(tabId); return }
      input.pool.closeTab(tabId)
      codevalancheStudioBrowserAgentActivity.forget(tabId)
    },
  }
}

/** The browser panel's agent wiring in one place: this project's activity, the runs
 * waiting on a consent, the strip's tabs and the recorded tab's focus. */
export function useCodevalancheStudioBrowserAgentStrip(input: Omit<Parameters<typeof buildCodevalancheStudioBrowserAgentStripTabs>[0], "activities" | "waitingRunIds"> & {
  conversationId: string | null
  pendingConsents: readonly { runKey?: string | null }[]
}) {
  const activities = useCodevalancheStudioBrowserAgentActivity().filter(entry => entry.workspaceId === input.workspaceId)
  const waitingRunIds = input.pendingConsents.flatMap(request => request.runKey ? [request.runKey] : [])
  const strip = buildCodevalancheStudioBrowserAgentStripTabs({ ...input, activities, waitingRunIds })
  useCodevalancheStudioBrowserAgentTabFocus({ workspaceId: input.workspaceId, conversationId: input.conversationId, tabs: input.tabs, selectTab: input.onSelectTab })
  return { ...strip, activities, waitingRunIds }
}
