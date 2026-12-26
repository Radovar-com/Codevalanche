/**
 * WHOSE SHELLS THE TERMINAL SHOWS (owner, 14 Oct 2026, afternoon: "what I
 * activate from the side menu in a conversation must stay ONLY on that
 * conversation; if I move to another conversation nothing is activated").
 *
 * Every shell the Terminal pane opens belongs to the conversation on screen
 * when it was opened. A conversation's Terminal shows its own shells and no
 * other's. Switching conversations hides shells and never stops them: coming
 * back shows them again, with their output (the host keeps it and replays it
 * into a fresh screen). A shell opened in a New task goes with it to the
 * conversation it becomes, and a shell that belongs to nobody -- one opened
 * before shells had a conversation, or one whose record was lost -- is taken
 * by the first conversation that opens the Terminal.
 *
 * KEPT ACROSS A RESTART (f39). The record lives in local storage:
 * a reload keeps it, as the host keeps the shells across a reload, and so does
 * a restart, after which the host lists the shells the last run left open as
 * ended, with their output, and each comes back in its own conversation.
 * It comes back once: with one more shell opened by itself at every start, a
 * conversation reopened daily would otherwise gather a tab per day.
 * Session ids are never handed out twice, so a record naming a shell the host
 * no longer knows only goes unused.
 * Bounded: CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_MAX conversations with
 * shells, the least recently touched forgotten first (their shells then
 * belong to nobody).
 *
 * Free of React: the sessions hook subscribes, and every rule is unit-tested.
 */
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
  isDraftWorkspaceConversationId,
  type CodevalancheWorkspaceConversationSummary,
} from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheDesktopPtyTabs } from "../../../lib/desktop/codevalancheDesktopPtyTabsModel.ts"

/** The conversation whose Terminal is on screen. */
type CodevalancheStudioTerminalConversation = Readonly<Pick<CodevalancheWorkspaceConversationSummary, "workspaceId"> & {
  /** The conversation on screen; the draft id (or null) for a New task. */
  conversationId: CodevalancheWorkspaceConversationSummary["id"] | typeof DRAFT_WORKSPACE_CONVERSATION_ID | null
  /** The project's listed conversations: a New task becoming one that was not listed keeps its shells. */
  conversations?: readonly Readonly<Pick<CodevalancheWorkspaceConversationSummary, "id">>[]
}>

export type { CodevalancheStudioTerminalConversation }

/** Bound on remembered conversations with shells; the least recently touched goes first. */
export const CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_MAX = 100
export const CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY = "codevalanche-studio:terminal-shell-owners:v1"

export function buildCodevalancheStudioTerminalConversationKey(workspaceId: string, conversationId: string | null): string {
  return `${workspaceId}\u0000${conversationId || DRAFT_WORKSPACE_CONVERSATION_ID}`
}

/**
 * A New task that just became a conversation is the same conversation: its
 * shells go with it. Recognised as a move from the project's draft to a
 * conversation that was not listed when the draft was entered (so it was
 * created from it) and has no shells of its own yet -- the rule the Browser
 * tabs and the panes follow.
 */
export function isCodevalancheStudioTerminalDraftHandoff(input: {
  from: { workspaceId: string | null; conversationId: string | null; listedConversationIds: ReadonlySet<string> }
  to: { workspaceId: string; conversationId: string | null }
  /** The conversation it goes to already has shells of its own. */
  toHasOwn: boolean
}): boolean {
  const fromConversation = input.from.conversationId || DRAFT_WORKSPACE_CONVERSATION_ID
  const toConversation = input.to.conversationId || DRAFT_WORKSPACE_CONVERSATION_ID
  return isDraftWorkspaceConversationId(fromConversation)
    && !isDraftWorkspaceConversationId(toConversation)
    && input.from.workspaceId !== null
    && input.from.workspaceId === input.to.workspaceId
    && !input.from.listedConversationIds.has(toConversation)
    && !input.toHasOwn
}

/**
 * The window's tabs as one conversation sees them: its own shells, in their
 * order, and one of them active -- the one already active, else the one it
 * had on screen last, else its newest -- or none.
 */
export function restrictCodevalancheStudioTerminalTabs(
  tabs: CodevalancheDesktopPtyTabs,
  visible: ReadonlySet<string>,
  lastActive: string | null,
): CodevalancheDesktopPtyTabs {
  const order = tabs.order.filter((sessionId) => visible.has(sessionId))
  if (order.length === tabs.order.length) return tabs
  const sessions = Object.create(null) as CodevalancheDesktopPtyTabs["sessions"]
  for (const sessionId of order) sessions[sessionId] = tabs.sessions[sessionId]!
  const has = (sessionId: string | null): sessionId is string => sessionId !== null && order.includes(sessionId)
  const activeSessionId = has(tabs.activeSessionId)
    ? tabs.activeSessionId
    : has(lastActive) ? lastActive : order.at(-1) ?? null
  return { sessions, order, activeSessionId }
}

type OwnersStorage = Pick<Storage, "getItem" | "setItem">

/**
 * A shell asked for in a conversation, whose host answer has not come back
 * yet (BUG-P15 E-02). The conversation is read when it is asked for; the
 * draft generation tells a New task that has since become a conversation
 * (its pending shells follow it) from the next New task in the same project
 * (which must not get them).
 */
type CodevalancheStudioTerminalClaimTicket = {
  readonly conversationKey: string
  readonly generation: number
}

export type CodevalancheStudioTerminalShellOwners = {
  /** Changes at every change of ownership; `useSyncExternalStore` reads it. */
  readonly version: () => number
  readonly subscribe: (listener: () => void) => () => void
  /** The conversation a shell belongs to, or null when it belongs to nobody. */
  readonly ownerOf: (sessionId: string) => string | null
  readonly shellsOf: (conversationKey: string) => readonly string[]
  /** True when the conversation has shells of its own. */
  readonly has: (conversationKey: string) => boolean
  /** The shell becomes the conversation's (and nobody else's). */
  readonly claim: (conversationKey: string, sessionId: string) => void
  /** Ended shells of an earlier run shown again in this one: the next start leaves them out. */
  readonly markRestored: (sessionIds: Iterable<string>) => ReadonlySet<string>
  /** The shells belong to nobody any more: their tabs are gone. */
  readonly release: (sessionIds: Iterable<string>) => void
  /** A New task became a conversation: its shells go with it. */
  readonly handOff: (fromKey: string, toKey: string) => void
  /** The shell the conversation had on screen, to show it again when it comes back. */
  readonly rememberActive: (conversationKey: string, sessionId: string) => void
  readonly activeOf: (conversationKey: string) => string | null
  /** A shell is being asked for in this conversation; settle the ticket when the answer is in. */
  readonly beginClaim: (conversationKey: string) => CodevalancheStudioTerminalClaimTicket
  /** The conversation the ticket's shell belongs to now: the one its New task became, if it did. */
  readonly resolveClaim: (ticket: CodevalancheStudioTerminalClaimTicket) => string
  readonly settleClaim: (ticket: CodevalancheStudioTerminalClaimTicket) => void
  /** True while a shell asked for in this conversation (this generation) has no answer yet. */
  readonly hasPending: (conversationKey: string) => boolean
}

function parseOwners(raw: string | null): Map<string, string[]> {
  const owners = new Map<string, string[]>()
  if (!raw) return owners
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; owners?: unknown }
    if (parsed?.v !== 1 || !Array.isArray(parsed.owners)) return owners
    for (const entry of parsed.owners) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) continue
      const shells = (entry[1] as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0)
      if (shells.length > 0) owners.set(entry[0], [...new Set(shells)])
    }
  } catch {
    // A record this build cannot read is "nobody owns anything": the first
    // Terminal opened takes the shells, which is what a fresh window does.
  }
  return owners
}

/** The window's local storage, or null where there is none (a blocked store). */
function resolveLocalStorage(): OwnersStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

export function createCodevalancheStudioTerminalShellOwners(options: {
  /** Asked at each use; null keeps the record in memory only. */
  storage?: () => OwnersStorage | null
  max?: number
} = {}): CodevalancheStudioTerminalShellOwners {
  const storage = options.storage ?? resolveLocalStorage
  const max = options.max ?? CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_MAX
  const listeners = new Set<() => void>()
  const lastActive = new Map<string, string>()
  /** Per key: how many times it was handed off (a draft becomes a conversation, then a new draft starts). */
  const generations = new Map<string, number>()
  /** "key\u0000generation" -> the conversation that generation became. Bounded like the owners. */
  const forwards = new Map<string, string>()
  /** "key\u0000generation" -> shells asked for and not answered yet. */
  const pending = new Map<string, number>()
  const generationOf = (key: string) => generations.get(key) ?? 0
  const ticketKey = (key: string, generation: number) => `${key}\u0000${generation}`
  /** Kept for this page, never written: the record is what the next start reads. */
  const restored = new Set<string>()
  let owners: Map<string, string[]> | null = null
  let version = 0

  const load = (): Map<string, string[]> => {
    if (owners) return owners
    let raw: string | null = null
    try {
      raw = storage()?.getItem(CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY) ?? null
    } catch {
      raw = null
    }
    owners = parseOwners(raw)
    return owners
  }
  /** Moves the conversation last (most recently touched); an empty list is removed. */
  const put = (current: Map<string, string[]>, key: string, shells: string[]) => {
    current.delete(key)
    if (shells.length > 0) current.set(key, shells)
  }
  const commit = () => {
    const kept = load()
    while (kept.size > max) kept.delete(kept.keys().next().value!)
    const current = new Map<string, string[]>()
    for (const [key, shells] of kept) put(current, key, shells.filter((id) => !restored.has(id)))
    try {
      storage()?.setItem(
        CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY,
        JSON.stringify({ v: 1, owners: [...current] }),
      )
    } catch {
      // A full or blocked store keeps the record for this page; a reload then
      // finds the shells belonging to nobody, and the first Terminal takes them.
    }
    version += 1
    for (const listener of [...listeners]) listener()
  }
  const ownerOf = (sessionId: string): string | null => {
    for (const [key, shells] of load()) if (shells.includes(sessionId)) return key
    return null
  }

  return {
    version: () => version,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ownerOf,
    shellsOf: (conversationKey) => load().get(conversationKey) ?? [],
    has: (conversationKey) => (load().get(conversationKey)?.length ?? 0) > 0,
    claim(conversationKey, sessionId) {
      const current = load()
      const owner = ownerOf(sessionId)
      if (owner === conversationKey) return
      if (owner !== null) put(current, owner, current.get(owner)!.filter((id) => id !== sessionId))
      put(current, conversationKey, [...(current.get(conversationKey) ?? []), sessionId])
      commit()
    },
    markRestored(sessionIds) {
      const shown = new Set(sessionIds)
      const before = restored.size
      for (const id of shown) if (ownerOf(id) !== null) restored.add(id)
      if (restored.size !== before) commit()
      return shown
    },
    release(sessionIds) {
      const gone = new Set(sessionIds)
      if (gone.size === 0) return
      for (const id of gone) restored.delete(id)
      const current = load()
      let changed = false
      for (const [key, shells] of [...current]) {
        const kept = shells.filter((id) => !gone.has(id))
        if (kept.length === shells.length) continue
        changed = true
        if (kept.length > 0) current.set(key, kept)
        else current.delete(key)
      }
      for (const [key, sessionId] of [...lastActive]) if (gone.has(sessionId)) lastActive.delete(key)
      if (changed) commit()
    },
    handOff(fromKey, toKey) {
      const current = load()
      const moving = current.get(fromKey)
      if (fromKey === toKey) return
      const generation = generationOf(fromKey)
      const waiting = pending.get(ticketKey(fromKey, generation)) ?? 0
      if (!moving && waiting === 0) return
      // Shells still being asked for in this New task follow it; the next New
      // task in the project is a new generation and gets none of them.
      if (waiting > 0) {
        forwards.set(ticketKey(fromKey, generation), toKey)
        while (forwards.size > max) forwards.delete(forwards.keys().next().value!)
        pending.delete(ticketKey(fromKey, generation))
      }
      generations.set(fromKey, generation + 1)
      if (!moving) {
        commit()
        return
      }
      current.delete(fromKey)
      const existing = current.get(toKey) ?? []
      put(current, toKey, [...existing, ...moving.filter((id) => !existing.includes(id))])
      const active = lastActive.get(fromKey)
      lastActive.delete(fromKey)
      if (active && !lastActive.has(toKey)) lastActive.set(toKey, active)
      commit()
    },
    rememberActive(conversationKey, sessionId) {
      lastActive.delete(conversationKey)
      lastActive.set(conversationKey, sessionId)
      while (lastActive.size > max) lastActive.delete(lastActive.keys().next().value!)
    },
    activeOf: (conversationKey) => lastActive.get(conversationKey) ?? null,
    beginClaim(conversationKey) {
      const generation = generationOf(conversationKey)
      const key = ticketKey(conversationKey, generation)
      pending.set(key, (pending.get(key) ?? 0) + 1)
      return { conversationKey, generation }
    },
    resolveClaim: (ticket) => forwards.get(ticketKey(ticket.conversationKey, ticket.generation)) ?? ticket.conversationKey,
    settleClaim(ticket) {
      const key = ticketKey(ticket.conversationKey, ticket.generation)
      const left = (pending.get(key) ?? 0) - 1
      if (left > 0) pending.set(key, left)
      else pending.delete(key)
    },
    hasPending: (conversationKey) => (pending.get(ticketKey(conversationKey, generationOf(conversationKey))) ?? 0) > 0,
  }
}

/** The window's one record: every Terminal pane, mounted or not, reads the same. */
export const codevalancheStudioTerminalShellOwners = createCodevalancheStudioTerminalShellOwners()
