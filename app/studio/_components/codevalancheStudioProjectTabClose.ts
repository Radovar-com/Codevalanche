import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes, type AgentMessageRequests } from "../../../lib/generated/contracts/agent-message/index.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import {
  closeCodevalancheStudioProjectTab,
  codevalancheStudioTabId,
  type CodevalancheStudioProjectTabsState,
} from "./codevalancheStudioProjectTabsModel.ts"

/** A successful response means native workspace ownership has actually ended. */
export async function closeCodevalancheStudioProjectWorkspace(workspaceId: string): Promise<void> {
  const response = await requestCodevalancheRoute(agentMessageRoutes["workspaces.close"].path, {
    method: agentMessageRoutes["workspaces.close"].method, headers: { "content-type": "application/json" }, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    body: JSON.stringify({ workspaceId } satisfies AgentMessageRequests["workspaces.close"]),
  })
  const payload: unknown = await response.json()
  if (!response.ok || !payload || typeof payload !== "object" || !("ok" in payload) || payload.ok !== true) {
    throw new CodevalancheStudioError("workspace_close_failed")
  }
}

type ClosePorts = {
  readState: () => CodevalancheStudioProjectTabsState
  updateState: (change: (state: CodevalancheStudioProjectTabsState) => CodevalancheStudioProjectTabsState) => void
  readActiveTab: () => string
  /** Includes an epoch so leaving and returning to a profile cannot revive old work. */
  readScope: () => string
  isMounted: () => boolean
  select: (tabId: string) => void
  onLastProjectClosed?: (workspaceId: string) => void
  /** The tab is already closed; its agents could not be stopped. */
  onFailure: () => void
  retryDelayMs?: number
  closeWorkspace?: (workspaceId: string) => Promise<void>
  /**
   * 1.1.36, bug 6: the project behind a tab no longer exists. There is nothing
   * native left to close, so its X closes the tab without asking, and a close
   * request the gone project refuses never keeps the tab open.
   */
  isWorkspaceGone?: (workspaceId: string) => boolean
}

/** The close gesture owns cleanup; selecting another project owns no process lifetime. The tab closes first. */
export function createCodevalancheStudioProjectTabClose(ports: ClosePorts) {
  const pending = new Map<string, Promise<boolean>>()
  function closeTab(tabId: string, scope = ports.readScope()): Promise<boolean> {
    if (scope !== ports.readScope()) return Promise.resolve(false)
    const key = JSON.stringify([scope, tabId])
    const existing = pending.get(key)
    if (existing) return existing
    const tab = ports.readState().tabs.find(candidate => codevalancheStudioTabId(candidate) === tabId)
    if (!tab || !ports.isMounted()) return Promise.resolve(false)
    const isCurrent = () => ports.isMounted() && ports.readScope() === scope
    const operation = (async () => {
      // ui-1145 (owner, 9 Nov 2026: X gave "could not complete this action"
      // and the project stayed open): the tab closes at once, like any app's
      // tab. Its agents are stopped after it, asked twice; only if they still
      // do not stop does the person get a message that says exactly that.
      if (!isCurrent()) return false
      let next: string | null = null
      let lastProjectClosed = false
      ports.updateState(current => {
        if (!current.tabs.some(candidate => codevalancheStudioTabId(candidate) === tabId)) return current
        const closed = closeCodevalancheStudioProjectTab(current, tabId)
        next = closed.next
        lastProjectClosed = tab.kind !== "task" && closed.state.tabs.length === 0
        return closed.state
      })
      if (next !== null && isCurrent() && ports.readActiveTab() === tabId) ports.select(next)
      if (lastProjectClosed && isCurrent()) ports.onLastProjectClosed?.(tab.workspaceId)
      // Individual task tabs may share one legacy workspace with other tasks.
      if (tab.kind !== "task" && ports.isWorkspaceGone?.(tab.workspaceId) !== true) {
        const close = ports.closeWorkspace ?? closeCodevalancheStudioProjectWorkspace
        try {
          await close(tab.workspaceId)
        } catch {
          await new Promise(resolve => setTimeout(resolve, ports.retryDelayMs ?? 1500))
          try { await close(tab.workspaceId) }
          catch { if (ports.isWorkspaceGone?.(tab.workspaceId) !== true && isCurrent()) ports.onFailure() }
        }
      }
      return next !== null
    })()
    pending.set(key, operation)
    void operation.finally(() => { if (pending.get(key) === operation) pending.delete(key) })
    return operation
  }
  return { closeTab }
}
