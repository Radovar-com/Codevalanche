import type { ProviderBrandId } from "../../../lib/ui/provider-brand-identity.ts"
import { resolveProviderBrandId } from "../../../lib/ui/provider-brand-identity.ts"
import { isCodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import { readStudioEngineRunningWork } from "./codevalancheStudioEngineState.ts"

/** `selectedModelId`: the run's picker id ("claude:claude-opus-5-5"), only to find its label; absent on legacy runs. */
export type CodevalancheBrowserAgentActor = Readonly<{ agentName: string | null; modelName: string | null; providerId: ProviderBrandId | null; selectedModelId?: string | null }>
export type CodevalancheBrowserAgentActivity = Readonly<{
  workspaceId: string; runId: string; conversationId: string | null; tabId: string
  actor: CodevalancheBrowserAgentActor; status: "acting" | "recent" | "idle"
  openedBy: (CodevalancheBrowserAgentActor & { at: number; runId: string }) | null
  lastActionAt: number
}>
type Command = { commandId: string; workspaceId: string; runId: string; conversationId: string | null; tabId: string | null; actor: CodevalancheBrowserAgentActor }
const EMPTY: readonly CodevalancheBrowserAgentActivity[] = Object.freeze([])
const EMPTY_ACTOR: CodevalancheBrowserAgentActor = Object.freeze({ agentName: null, modelName: null, providerId: null })
type RunIdentity = Pick<ReturnType<typeof readStudioEngineRunningWork>["items"][number],
  "runId" | "engineLabel" | "runModelId"> & { runProviderDriverId?: string }
/** Tab 6, badge 8: a tab the person took over from the bottom band, in its project. */
export type CodevalancheBrowserAgentHeldTab = Readonly<{ workspaceId: string; tabId: string }>
const EMPTY_HELD: readonly CodevalancheBrowserAgentHeldTab[] = Object.freeze([])
export const CODEVALANCHE_BROWSER_AGENT_RECENT_MS = 2000

/** Action metadata only: never reads the page, captures it, or persists a browsing log. */
export function createCodevalancheStudioBrowserAgentActivity(deps: {
  now?: () => number; maxEntries?: number
  readRunIdentities?: () => readonly RunIdentity[]
  setTimer?: (callback: () => void, delayMs: number) => unknown; clearTimer?: (timer: unknown) => void
} = {}) {
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((callback, delay) => setTimeout(callback, delay))
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const max = deps.maxEntries ?? 256
  const rows = new Map<string, CodevalancheBrowserAgentActivity>()
  const commands = new Map<string, Command>()
  const owners = new Map<string, string>()
  const closed = new Set<string>()
  const listeners = new Set<() => void>()
  let snapshot = EMPTY
  const held = new Map<string, string>()
  let heldTabs = EMPTY_HELD
  function readHeld() { heldTabs = held.size ? Object.freeze([...held].map(([tabId, workspaceId]) => Object.freeze({ workspaceId, tabId }))) : EMPTY_HELD }
  function publishHeld() { readHeld(); notify() }
  let timer: unknown = null
  function notify() {
    for (const listener of listeners) {
      try { listener() } catch { /* Display subscribers never gate the real tool operation. */ }
    }
  }
  function publish() { snapshot = Object.freeze([...rows.values()]); notify() }
  function arm() {
    if (timer !== null) clearTimer(timer)
    timer = null
    const deadlines = [...rows.values()].filter(row => row.status === "recent").map(row => row.lastActionAt + CODEVALANCHE_BROWSER_AGENT_RECENT_MS)
    if (!deadlines.length) return
    timer = setTimer(() => {
      timer = null
      for (const [id, row] of rows) if (row.status === "recent" && now() >= row.lastActionAt + CODEVALANCHE_BROWSER_AGENT_RECENT_MS) {
        rows.set(id, Object.freeze({ ...row, status: "idle" }))
      }
      publish(); arm()
    }, Math.max(0, Math.min(...deadlines) - now()))
  }
  function room(tabId: string) {
    if (rows.has(tabId) || rows.size < max) return true
    const oldest = [...rows.values()].filter(row => row.status === "idle").sort((a, b) => a.lastActionAt - b.lastActionAt)[0]
    if (!oldest) return false
    rows.delete(oldest.tabId)
    return true
  }
  return {
    getSnapshot: () => snapshot,
    /** Take over / Give back: what the person holds. The worker tells the server; nothing here touches the page. */
    getHeldTabs: () => heldTabs,
    takeOver(workspaceId: string, tabId: string) { if (!workspaceId || !tabId || held.get(tabId) === workspaceId) return; held.set(tabId, workspaceId); publishHeld() },
    giveBack(tabId: string) { if (held.delete(tabId)) publishHeld() },
    /** A run-list change still wakes pending tab-hold retries. The list stays in the engine store. */
    notifyRunIdentitiesChanged: notify,
    actorForRun(runId: string): CodevalancheBrowserAgentActor {
      const items = deps.readRunIdentities?.() ?? readStudioEngineRunningWork().items
      for (let index = items.length - 1; index >= Math.max(0, items.length - max); index--) {
        const item = items[index]
        if (item.runId === runId) return Object.freeze({ agentName: null,
          modelName: item.runModelId || item.engineLabel || null, selectedModelId: item.engineLabel || null,
          providerId: isCodevalancheProviderDriverId(item.runProviderDriverId) ? resolveProviderBrandId(item.runProviderDriverId) : null })
      }
      return EMPTY_ACTOR
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    start(input: Command): boolean {
      if (!input.runId || !input.workspaceId || !input.commandId || commands.has(input.commandId) || commands.size >= max) return false
      if (input.tabId && (owners.has(input.tabId) || !room(input.tabId))) return false
      if (input.tabId) closed.delete(input.tabId)
      const actor = Object.freeze({ agentName: input.actor.agentName, modelName: input.actor.modelName, providerId: input.actor.providerId, selectedModelId: input.actor.selectedModelId ?? null })
      const command: Command = { commandId: input.commandId, workspaceId: input.workspaceId, runId: input.runId, conversationId: input.conversationId, tabId: input.tabId, actor }
      commands.set(command.commandId, command)
      if (command.tabId) {
        const previous = rows.get(command.tabId)
        owners.set(command.tabId, command.commandId)
        rows.set(command.tabId, Object.freeze({ workspaceId: command.workspaceId, runId: command.runId, conversationId: command.conversationId,
          tabId: command.tabId, actor, status: "acting", openedBy: previous?.openedBy ?? null, lastActionAt: now() }))
        publish(); arm()
      }
      return true
    },
    finish(commandId: string, result: { success: boolean; tabId?: string | null; opened?: boolean }) {
      const command = commands.get(commandId)
      if (!command) return
      commands.delete(commandId)
      const tabId = command.tabId ?? (result.success ? result.tabId : null)
      if (!tabId || closed.has(tabId) || (owners.has(tabId) && owners.get(tabId) !== commandId) || !room(tabId)) return
      owners.delete(tabId)
      const previous = rows.get(tabId)
      rows.set(tabId, Object.freeze({ workspaceId: command.workspaceId, runId: command.runId, conversationId: command.conversationId,
        tabId, actor: command.actor, lastActionAt: now(), status: result.success ? "recent" : "idle",
        openedBy: previous?.openedBy ?? (result.success && result.opened ? Object.freeze({ ...command.actor, runId: command.runId, at: now() }) : null) }))
      publish(); arm()
    },
    stopWorkspace(workspaceId: string) {
      for (const [id, command] of commands) if (command.workspaceId === workspaceId) { commands.delete(id); if (command.tabId) owners.delete(command.tabId) }
      for (const [id, row] of rows) if (row.workspaceId === workspaceId && row.status !== "idle") rows.set(id, Object.freeze({ ...row, status: "idle" }))
      publish(); arm()
    },
    forget(tabId: string) {
      closed.add(tabId)
      while (closed.size > max) closed.delete(closed.values().next().value!)
      const owner = owners.get(tabId)
      if (owner) commands.delete(owner)
      owners.delete(tabId); rows.delete(tabId); held.delete(tabId); readHeld(); publish(); arm()
    },
  }
}
export const codevalancheStudioBrowserAgentActivity = createCodevalancheStudioBrowserAgentActivity()
