/**
 * THE SIDE CHATS OF EACH CONVERSATION (owner, 14 Oct 2026: the Side chat pane
 * has tabs, "+" adds one, and each is kept like the single side chat was;
 * owner, 14 Oct 2026 afternoon: what a conversation opens on the right is
 * that conversation's own, so its side chats are too).
 *
 * Each tab is a real conversation of the project. Every conversation keeps
 * its own tabs; one record per project holds them all on this computer, the
 * most recently changed conversation last, beside the older single-side-chat
 * key (which keeps naming one tab, so a build that knows only that key still
 * finds it). A closed tab goes to the project's `spare` list: while its
 * conversation never got a message it stays out of the project's list
 * (codevalancheStudioSideChatVisibility.ts), and the next "+" in any
 * conversation takes it again instead of creating one more empty record.
 *
 * Closing a conversation's last tab closes the pane, and opening the pane
 * again brings that same side chat back (owner, 3 Nov 2026: reopening is not
 * a new copy each time). `closed` remembers, per conversation, the side chat
 * its last closed tab showed; "+" still makes a new one.
 *
 * RETIRED HERE: one tab list per project (`side-chat-tabs:v1:`, the morning of
 * 14 Oct). Its tabs are read once as spare side chats, so the empty ones stay
 * out of the list and the next "+" reuses them.
 *
 * Pure: storage is passed in, so every rule is unit-tested directly.
 */
import { isDraftWorkspaceConversationId } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

export type CodevalancheStudioSideChatTabs = {
  /** Each conversation's side chats (conversation ids, in tab order), the most recently changed conversation last. */
  readonly conversations: readonly (readonly [conversationId: string, tabs: readonly string[]])[]
  /** Closed tabs, newest first: the next "+" takes one that never got a message. */
  readonly spare: readonly string[]
  /** Per conversation, the side chat of its last closed tab: opening the pane again brings it back. Optional for older callers. */
  readonly closed?: readonly (readonly [conversationId: string, sideChatId: string])[]
}

export const CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY: CodevalancheStudioSideChatTabs = Object.freeze({
  conversations: Object.freeze([]) as CodevalancheStudioSideChatTabs["conversations"],
  spare: Object.freeze([]) as readonly string[],
  closed: Object.freeze([]) as NonNullable<CodevalancheStudioSideChatTabs["closed"]>,
})

/** Bounds: tabs per conversation, spare side chats per project, conversations remembered per project. */
export const CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX = 12
export const CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX = 8
export const CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX = 100
/** The morning's project-wide tabs, read once as spare side chats. */
const MIGRATED_SPARE_MAX = CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX + CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX

/** The older single-side-chat key; still written with one tab. */
export function buildCodevalancheStudioSideChatStorageKey(workspaceId: string): string {
  return `codevalanche-studio:side-chat-conversation:${workspaceId}`
}

export function buildCodevalancheStudioSideChatTabsStorageKey(workspaceId: string): string {
  return `codevalanche-studio:side-chat-tabs:v2:${workspaceId}`
}

function buildRetiredSideChatTabsStorageKey(workspaceId: string): string {
  return `codevalanche-studio:side-chat-tabs:v1:${workspaceId}`
}

const ID_PATTERN = /^[^\s]{1,200}$/u

function ids(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || !ID_PATTERN.test(entry) || out.includes(entry)) continue
    out.push(entry)
    if (out.length >= max) break
  }
  return out
}

type ReadableStorage = Pick<Storage, "getItem">
type WritableStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

/** Every conversation the side chats own: every conversation's tabs, the spare ones and the closed ones. */
export function listCodevalancheStudioSideChatConversationIds(state: CodevalancheStudioSideChatTabs): string[] {
  return [...new Set([...state.conversations.flatMap(([, tabs]) => tabs), ...state.spare, ...(state.closed ?? []).map(([, id]) => id)])]
}

function readClosed(value: unknown, named: ReadonlySet<string>): [string, string][] {
  if (!Array.isArray(value)) return []
  const out = new Map<string, string>()
  const seen = new Set<string>()
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") continue
    if (!ID_PATTERN.test(entry[0]) || !ID_PATTERN.test(entry[1]) || named.has(entry[1]) || seen.has(entry[1])) continue
    seen.add(entry[1])
    out.delete(entry[0])
    out.set(entry[0], entry[1])
  }
  return [...out].slice(-CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX)
}

/** Drops `sideChatId` from the closed record (it is a tab again, or gone). */
function withoutClosed(state: CodevalancheStudioSideChatTabs, sideChatId: string): CodevalancheStudioSideChatTabs["closed"] {
  const closed = state.closed ?? []
  return closed.some(([, id]) => id === sideChatId) ? closed.filter(([, id]) => id !== sideChatId) : closed
}

function readConversations(value: unknown): [string, string[]][] {
  if (!Array.isArray(value)) return []
  const out = new Map<string, string[]>()
  const seen = new Set<string>()
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !ID_PATTERN.test(entry[0])) continue
    // A side chat belongs to one conversation: the first that names it keeps it.
    const tabs = ids(entry[1], CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX).filter((id) => !seen.has(id))
    for (const id of tabs) seen.add(id)
    out.delete(entry[0])
    if (tabs.length > 0) out.set(entry[0], tabs)
  }
  return [...out].slice(-CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX)
}

/**
 * Tolerant read: a broken record is no record. The morning's project-wide
 * tabs and the older single key count as spare side chats when nothing names
 * them, so an empty one stays out of the project's list.
 */
export function readCodevalancheStudioSideChatTabs(workspaceId: string, storage: ReadableStorage | null): CodevalancheStudioSideChatTabs {
  if (!storage) return CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY
  let conversations: [string, string[]][] = []
  let spare: string[] = []
  let closed: [string, string][] = []
  try {
    const raw = storage.getItem(buildCodevalancheStudioSideChatTabsStorageKey(workspaceId))
    if (raw) {
      const parsed = JSON.parse(raw) as { conversations?: unknown; spare?: unknown }
      conversations = readConversations(parsed?.conversations)
      const named = new Set(conversations.flatMap(([, tabs]) => tabs))
      spare = ids(parsed?.spare, CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX).filter((id) => !named.has(id))
      closed = readClosed((parsed as { closed?: unknown })?.closed, named)
    } else {
      const retired = storage.getItem(buildRetiredSideChatTabsStorageKey(workspaceId))
      const parsed = retired ? JSON.parse(retired) as { tabs?: unknown; spare?: unknown } : null
      spare = ids([...(Array.isArray(parsed?.tabs) ? parsed.tabs : []), ...(Array.isArray(parsed?.spare) ? parsed.spare : [])], MIGRATED_SPARE_MAX)
    }
  } catch {
    conversations = []
    spare = []
    closed = []
  }
  const state: CodevalancheStudioSideChatTabs = { conversations, spare, closed }
  try {
    const legacy = storage.getItem(buildCodevalancheStudioSideChatStorageKey(workspaceId))?.trim()
    if (legacy && ID_PATTERN.test(legacy) && !listCodevalancheStudioSideChatConversationIds(state).includes(legacy)) {
      spare = [legacy, ...spare].slice(0, MIGRATED_SPARE_MAX)
    }
  } catch {
    // A blocked storage costs only the remembered side chats.
  }
  return conversations.length === 0 && spare.length === 0 && closed.length === 0 ? CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY : { conversations, spare, closed }
}

export function writeCodevalancheStudioSideChatTabs(workspaceId: string, state: CodevalancheStudioSideChatTabs, storage: WritableStorage | null): void {
  if (!storage) return
  try {
    storage.setItem(buildCodevalancheStudioSideChatTabsStorageKey(workspaceId), JSON.stringify({ conversations: state.conversations, spare: state.spare, closed: state.closed ?? [] }))
    storage.removeItem(buildRetiredSideChatTabsStorageKey(workspaceId))
    // The older key names the first tab of the conversation changed last.
    const first = [...state.conversations].reverse().find(([, tabs]) => tabs.length > 0)?.[1][0]
    if (first) storage.setItem(buildCodevalancheStudioSideChatStorageKey(workspaceId), first)
    else storage.removeItem(buildCodevalancheStudioSideChatStorageKey(workspaceId))
  } catch {
    // A blocked localStorage only costs the side chats across reloads.
  }
}

/** One conversation's side chats, in tab order. */
export function selectCodevalancheStudioSideChatConversationTabs(state: CodevalancheStudioSideChatTabs, conversationId: string | null): readonly string[] {
  if (!conversationId) return []
  return state.conversations.find(([owner]) => owner === conversationId)?.[1] ?? []
}

/**
 * Sets one conversation's tabs; it becomes the most recently changed. Past
 * the bound, the least recently changed conversation's tabs become spare.
 */
function withConversationTabs(state: CodevalancheStudioSideChatTabs, conversationId: string, tabs: readonly string[], spare: readonly string[]): CodevalancheStudioSideChatTabs {
  const others = state.conversations.filter(([owner]) => owner !== conversationId)
  let conversations = tabs.length > 0 ? [...others, [conversationId, tabs] as const] : others
  let nextSpare = spare
  while (conversations.length > CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX) {
    nextSpare = [...nextSpare, ...conversations[0]![1].filter((id) => !nextSpare.includes(id))].slice(0, CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX)
    conversations = conversations.slice(1)
  }
  return { conversations, spare: nextSpare, closed: state.closed ?? [] }
}

/** Adds (or keeps) a tab for `sideChatId` in `conversationId`, last; it leaves the spare list and any other conversation. */
export function addCodevalancheStudioSideChatTab(state: CodevalancheStudioSideChatTabs, conversationId: string, sideChatId: string): CodevalancheStudioSideChatTabs {
  const current = selectCodevalancheStudioSideChatConversationTabs(state, conversationId)
  if (current.includes(sideChatId)) return state
  const elsewhere = {
    ...state,
    closed: withoutClosed(state, sideChatId),
    conversations: state.conversations.map(([owner, tabs]) => [owner, owner === conversationId ? tabs : tabs.filter((id) => id !== sideChatId)] as const)
      .filter(([, tabs]) => tabs.length > 0),
  }
  return withConversationTabs(elsewhere, conversationId, [...current, sideChatId].slice(-CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX), state.spare.filter((id) => id !== sideChatId))
}

/**
 * Closes a tab of `conversationId`; its side chat becomes spare. While it
 * never got a message it stays out of the project's list and the next "+"
 * takes it again (after checking it is still empty); one with messages is
 * listed like any other conversation of the project, by the visibility rule,
 * whatever this list says.
 */
export function closeCodevalancheStudioSideChatTab(
  state: CodevalancheStudioSideChatTabs,
  conversationId: string,
  sideChatId: string,
): CodevalancheStudioSideChatTabs {
  const current = selectCodevalancheStudioSideChatConversationTabs(state, conversationId)
  if (!current.includes(sideChatId)) return state
  // A New task has nothing to copy, so its side chats are reused as spare ones instead.
  const closed = isDraftWorkspaceConversationId(conversationId) ? state.closed ?? [] : [
    ...(state.closed ?? []).filter(([owner, id]) => owner !== conversationId && id !== sideChatId),
    [conversationId, sideChatId] as const,
  ].slice(-CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX)
  return withConversationTabs(
    { ...state, closed },
    conversationId,
    current.filter((id) => id !== sideChatId),
    [sideChatId, ...state.spare.filter((id) => id !== sideChatId)].slice(0, CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX),
  )
}

/** A New task asked for again starts with no side chats: the draft's tabs become spare. */
export function releaseCodevalancheStudioSideChatConversationTabs(state: CodevalancheStudioSideChatTabs, conversationId: string): CodevalancheStudioSideChatTabs {
  const current = selectCodevalancheStudioSideChatConversationTabs(state, conversationId)
  if (current.length === 0) return state
  return {
    conversations: state.conversations.filter(([owner]) => owner !== conversationId),
    spare: [...current, ...state.spare.filter((id) => !current.includes(id))].slice(0, CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX),
    closed: state.closed ?? [],
  }
}

/**
 * A New task that became a conversation keeps its side chats, and the next
 * New task starts with none. Only from the draft, and only to a conversation
 * that has none of its own.
 */
export function handOffCodevalancheStudioSideChatTabs(state: CodevalancheStudioSideChatTabs, fromConversationId: string, toConversationId: string): CodevalancheStudioSideChatTabs {
  if (!isDraftWorkspaceConversationId(fromConversationId) || isDraftWorkspaceConversationId(toConversationId)) return state
  const moving = selectCodevalancheStudioSideChatConversationTabs(state, fromConversationId)
  if (moving.length === 0 || selectCodevalancheStudioSideChatConversationTabs(state, toConversationId).length > 0) return state
  return withConversationTabs({ ...state, conversations: state.conversations.filter(([owner]) => owner !== fromConversationId) }, toConversationId, moving, state.spare)
}

/** The side chat `conversationId`'s last closed tab showed, which opening the pane again brings back, or null. */
export function peekCodevalancheStudioSideChatClosed(state: CodevalancheStudioSideChatTabs, conversationId: string | null): string | null {
  if (!conversationId) return null
  return (state.closed ?? []).find(([owner]) => owner === conversationId)?.[1] ?? null
}

/** The spare side chat the next "+" tries first, or null. */
export function peekCodevalancheStudioSideChatSpare(state: CodevalancheStudioSideChatTabs): string | null {
  return state.spare[0] ?? null
}

/**
 * A spare side chat that got a message since is no longer one for "+"; the
 * conversation it was copied from still brings it back when its pane opens.
 */
export function dropCodevalancheStudioSideChatSpare(state: CodevalancheStudioSideChatTabs, sideChatId: string): CodevalancheStudioSideChatTabs {
  if (!state.spare.includes(sideChatId)) return state
  return { ...state, spare: state.spare.filter((id) => id !== sideChatId) }
}

/** Forgets a side chat that no longer exists or that turned out not to be empty, wherever it is. */
export function forgetCodevalancheStudioSideChatConversation(state: CodevalancheStudioSideChatTabs, sideChatId: string): CodevalancheStudioSideChatTabs {
  if (!listCodevalancheStudioSideChatConversationIds(state).includes(sideChatId)) return state
  return {
    conversations: state.conversations.map(([owner, tabs]) => [owner, tabs.filter((id) => id !== sideChatId)] as const).filter(([, tabs]) => tabs.length > 0),
    spare: state.spare.filter((id) => id !== sideChatId),
    closed: withoutClosed(state, sideChatId),
  }
}

/** The tab a pane shows: the remembered one while it is open, else the first. */
export function resolveCodevalancheStudioSideChatActiveTab(tabs: readonly string[], remembered: string | null | undefined): string | null {
  if (remembered && tabs.includes(remembered)) return remembered
  return tabs[0] ?? null
}

/** After closing `closed`, the neighbour that takes its place: the next tab, else the previous. */
export function resolveCodevalancheStudioSideChatNeighbour(tabs: readonly string[], closed: string): string | null {
  const index = tabs.indexOf(closed)
  if (index === -1) return tabs[0] ?? null
  return tabs[index + 1] ?? tabs[index - 1] ?? null
}
