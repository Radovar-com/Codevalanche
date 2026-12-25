/**
 * The top tab bar (Maintainer, 2 Nov 2026, the approved prototype v12): 🏠 Home that
 * never closes, one tab per open project, each remembering the conversation it
 * was left on. Pure on purpose: what a tab is, where a close lands and what a
 * tab counts are rules, unit-tested without React.
 */

import { isCodevalancheAppOwnFolder } from "./codevalancheStudioAppOwnFolder.ts"

export const CODEVALANCHE_STUDIO_PROJECT_TABS_HOME = "home"
const MAX_TABS = 200
const MAX_CLOSED = 12
const MAX_TEXT = 300

export type CodevalancheStudioProjectTab = {
  workspaceId: string
  /** Projectless conversations have their own tab, even in a shared legacy workspace. */
  kind?: "task"
  /** The name last seen, so a project whose folder went missing still has a label. */
  name: string
  conversationId: string | null
}

export const codevalancheStudioTaskTabId = (workspaceId: string, conversationId: string) =>
  `task:${encodeURIComponent(workspaceId)}:${encodeURIComponent(conversationId)}`
export const codevalancheStudioTabId = (tab: CodevalancheStudioProjectTab) =>
  tab.kind === "task" && tab.conversationId ? codevalancheStudioTaskTabId(tab.workspaceId, tab.conversationId) : tab.workspaceId

export type CodevalancheStudioProjectTabsState = {
  tabs: readonly CodevalancheStudioProjectTab[]
  /** What Home was left on: the app's general state has a conversation too. */
  home: { workspaceId: string; conversationId: string } | null
  /** The history behind the tab list, newest first: a reopened tab comes back as it was. */
  closed: readonly CodevalancheStudioProjectTab[]
}

export type CodevalancheStudioProjectTabStatus = {
  /** Yellow: replies and questions waiting for the person. */
  waiting: number
  /** Red: an error, or the project's folder is gone. */
  errors: number
  /** The blue ring. */
  working: boolean
}

export const CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY: CodevalancheStudioProjectTabsState = Object.freeze({ tabs: [], home: null, closed: [] })
export const CODEVALANCHE_STUDIO_PROJECT_TAB_IDLE: CodevalancheStudioProjectTabStatus = Object.freeze({ waiting: 0, errors: 0, working: false })

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() && value.length <= MAX_TEXT ? value : null

/** Tolerant: a value this build cannot read is "no tabs open", never a failed Studio. */
export function parseCodevalancheStudioProjectTabs(raw: string | null): CodevalancheStudioProjectTabsState {
  if (!raw) return CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY
  try {
    const parsed = JSON.parse(raw) as { tabs?: unknown; closed?: unknown; home?: { workspaceId?: unknown; conversationId?: unknown } | null }
    const seen = new Set<string>()
    const read = (entries: unknown, limit: number) => {
      const rows: CodevalancheStudioProjectTab[] = []
      for (const entry of Array.isArray(entries) ? entries.slice(0, limit) : []) {
        const record = entry as Record<string, unknown> | null
        const workspaceId = text(record?.workspaceId)
        if (!workspaceId) continue
        const conversationId = text(record?.conversationId)
        if (record?.kind === "task" && !conversationId) continue
        const row: CodevalancheStudioProjectTab = { workspaceId, name: text(record?.name) ?? "", conversationId, ...(record?.kind === "task" ? { kind: "task" } : {}) }
        const id = codevalancheStudioTabId(row)
        if (seen.has(id)) continue
        seen.add(id)
        rows.push(row)
      }
      return rows
    }
    const tabs = read(parsed?.tabs, MAX_TABS)
    const closed = read(parsed?.closed, MAX_CLOSED)
    const homeWorkspaceId = text(parsed?.home?.workspaceId)
    const homeConversationId = text(parsed?.home?.conversationId)
    return { tabs, closed, home: homeWorkspaceId && homeConversationId ? { workspaceId: homeWorkspaceId, conversationId: homeConversationId } : null }
  } catch {
    return CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY
  }
}

/** Adds the project's tab, or brings its remembered conversation up to date. The same object when nothing moved. */
export function openCodevalancheStudioProjectTab(
  state: CodevalancheStudioProjectTabsState,
  input: { workspaceId: string; name: string; conversationId?: string | null; kind?: "task" },
): CodevalancheStudioProjectTabsState {
  const id = codevalancheStudioTabId({ ...input, conversationId: input.conversationId ?? null })
  const existing = state.tabs.find((tab) => codevalancheStudioTabId(tab) === id)
  const conversationId = input.conversationId ?? existing?.conversationId ?? null
  if (!existing) return { ...state, tabs: [...state.tabs, { workspaceId: input.workspaceId, name: input.name, conversationId, ...(input.kind === "task" ? { kind: "task" } : {}) }], closed: state.closed.filter((tab) => codevalancheStudioTabId(tab) !== id) }
  if (existing.name === input.name && existing.conversationId === conversationId) return state
  return { ...state, tabs: state.tabs.map((tab) => tab === existing ? { ...tab, name: input.name, conversationId } : tab) }
}

export function rememberCodevalancheStudioHomeConversation(
  state: CodevalancheStudioProjectTabsState,
  home: { workspaceId: string; conversationId: string },
): CodevalancheStudioProjectTabsState {
  if (state.home?.workspaceId === home.workspaceId && state.home.conversationId === home.conversationId) return state
  return { ...state, home }
}

/** As in the prototype: closing lands on the tab to the left, and on Home past the first. */
export function closeCodevalancheStudioProjectTab(
  state: CodevalancheStudioProjectTabsState,
  workspaceId: string,
): { state: CodevalancheStudioProjectTabsState; next: string } {
  const index = state.tabs.findIndex((tab) => codevalancheStudioTabId(tab) === workspaceId)
  if (index < 0) return { state, next: CODEVALANCHE_STUDIO_PROJECT_TABS_HOME }
  return {
    state: { ...state, tabs: state.tabs.filter((tab) => codevalancheStudioTabId(tab) !== workspaceId),
      closed: [state.tabs[index]!, ...state.closed.filter((tab) => codevalancheStudioTabId(tab) !== workspaceId)].slice(0, MAX_CLOSED) },
    next: state.tabs[index - 1] ? codevalancheStudioTabId(state.tabs[index - 1]!) : CODEVALANCHE_STUDIO_PROJECT_TABS_HOME,
  }
}

/**
 * 1.1.36, bug 6 (Maintainer, 8 Nov 2026): a deleted project takes every tab it owns
 * with it -- its project tab and its conversations' tabs -- and leaves no trace
 * in the reopen history or as Home's remembered conversation. When the active
 * tab was one of them, the neighbour takes over: the nearest remaining tab to
 * its left, else to its right, else Home. `next` is null when the active tab
 * stays.
 */
export function removeCodevalancheStudioWorkspaceTabs(
  state: CodevalancheStudioProjectTabsState,
  workspaceId: string,
  activeTabId: string,
): { state: CodevalancheStudioProjectTabsState; next: string | null } {
  const owned = (tab: CodevalancheStudioProjectTab) => tab.workspaceId === workspaceId
  const homeOwned = state.home?.workspaceId === workspaceId
  if (!state.tabs.some(owned) && !state.closed.some(owned) && !homeOwned) return { state, next: null }
  const activeIndex = state.tabs.findIndex((tab) => codevalancheStudioTabId(tab) === activeTabId)
  const activeRemoved = activeIndex >= 0 && owned(state.tabs[activeIndex]!)
  let next: string | null = null
  if (activeRemoved) {
    const left = state.tabs.slice(0, activeIndex).reverse().find((tab) => !owned(tab))
    const right = state.tabs.slice(activeIndex + 1).find((tab) => !owned(tab))
    const neighbour = left ?? right
    next = neighbour ? codevalancheStudioTabId(neighbour) : CODEVALANCHE_STUDIO_PROJECT_TABS_HOME
  }
  return {
    state: { tabs: state.tabs.filter((tab) => !owned(tab)), closed: state.closed.filter((tab) => !owned(tab)), home: homeOwned ? null : state.home },
    next,
  }
}

/**
 * MENIURI-24n (T2/T3): a conversation changed somewhere (menu, header, tab).
 * Deleted or archived: its task tab leaves the bar, the reopen history and
 * Home's memory -- it is not a tab anyone can come back to. Renamed: its task
 * tab takes the new name at once, even when it is not the active tab. The
 * route is the caller's: the menu that deleted the open chat already moves on.
 */
export function applyCodevalancheStudioConversationChangeToTabs(
  state: CodevalancheStudioProjectTabsState,
  change: { workspaceId: string; conversationId: string; gone: boolean; title: string | null },
): CodevalancheStudioProjectTabsState {
  const id = codevalancheStudioTaskTabId(change.workspaceId, change.conversationId)
  const isTask = (tab: CodevalancheStudioProjectTab) => codevalancheStudioTabId(tab) === id
  if (change.gone) {
    const homeGone = state.home?.workspaceId === change.workspaceId && state.home.conversationId === change.conversationId
    if (!state.tabs.some(isTask) && !state.closed.some(isTask) && !homeGone) return state
    return { tabs: state.tabs.filter(tab => !isTask(tab)), closed: state.closed.filter(tab => !isTask(tab)), home: homeGone ? null : state.home }
  }
  const title = text(change.title?.trim())
  if (!title || !state.tabs.some(tab => isTask(tab) && tab.name !== title)) return state
  return { ...state, tabs: state.tabs.map(tab => isTask(tab) ? { ...tab, name: title } : tab) }
}

/** Move an existing tab relative to another without changing the active tab, metadata, or closed history. */
export function moveCodevalancheStudioProjectTab(state: CodevalancheStudioProjectTabsState, sourceId: string, targetId: string, position: "before" | "after"): CodevalancheStudioProjectTabsState {
  if (sourceId === targetId) return state
  const source = state.tabs.find(tab => codevalancheStudioTabId(tab) === sourceId)
  if (!source || !state.tabs.some(tab => codevalancheStudioTabId(tab) === targetId)) return state
  const tabs = state.tabs.filter(tab => codevalancheStudioTabId(tab) !== sourceId)
  const index = tabs.findIndex(tab => codevalancheStudioTabId(tab) === targetId)
  tabs.splice(index + (position === "after" ? 1 : 0), 0, source)
  return tabs.every((tab, index) => tab === state.tabs[index]) ? state : { ...state, tabs }
}

/** Home first, then the tabs in their order: what Ctrl Tab walks and Ctrl Alt 1…9 count. */
export function listCodevalancheStudioProjectTabIds(state: CodevalancheStudioProjectTabsState): string[] {
  return [CODEVALANCHE_STUDIO_PROJECT_TABS_HOME, ...state.tabs.map(codevalancheStudioTabId)]
}

export function resolveCodevalancheStudioNextProjectTab(ids: readonly string[], active: string, step: 1 | -1): string {
  const index = ids.indexOf(active)
  return ids[(Math.max(index, 0) + step + ids.length) % ids.length] ?? CODEVALANCHE_STUDIO_PROJECT_TABS_HOME
}

/**
 * What a keystroke asks of the bar. Ctrl 1…8 stay the right panes'. AltGr IS
 * Ctrl+Alt to Windows, and on a Romanian keyboard AltGr+digit types a character,
 * so it must reach the composer untouched.
 */
export function readCodevalancheStudioProjectTabShortcut(event: {
  key: string; code?: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean; altGraph: boolean
}): { kind: "cycle"; step: 1 | -1 } | { kind: "position"; index: number } | { kind: "close" | "reopen" | "list" } | null {
  if (event.metaKey || event.altGraph || !event.ctrlKey) return null
  // A non-Latin layout (Cyrillic, Greek...) types its own letter on the W key;
  // the physical key then names the shortcut, as the app keymap already does.
  // A Latin letter always wins, so Dvorak and QWERTZ keep their printed letters.
  const physical = /^Key([A-Z])$/u.exec(event.code ?? "")?.[1]
  const letter = (physical && event.key.length === 1 && event.key.charCodeAt(0) > 0x7f ? physical : event.key).toLowerCase()
  if (!event.altKey && !event.shiftKey && letter === "w") return { kind: "close" }
  if (!event.altKey && event.shiftKey && letter === "t") return { kind: "reopen" }
  if (!event.altKey && event.shiftKey && letter === "y") return { kind: "list" }
  if (event.key === "Tab" && !event.altKey) return { kind: "cycle", step: event.shiftKey ? -1 : 1 }
  const digit = /^Digit([1-9])$/u.exec(event.code ?? "")?.[1] ?? (/^[1-9]$/u.test(event.key) ? event.key : null)
  if (event.altKey && !event.shiftKey && digit) return { kind: "position", index: Number(digit) - 1 }
  return null
}

type RunningItem = {
  workspaceId?: string | null
  conversationId?: string | null
  liveness: string
  needsAttention: string | null
}

type ConversationIndex = ReadonlyMap<string, ReadonlySet<string>>

function addConversation(index: Map<string, Set<string>>, workspaceId: string, conversationId: string) {
  let ids = index.get(workspaceId)
  if (!ids) index.set(workspaceId, ids = new Set())
  ids.add(conversationId)
}

// The unread snapshot usually outlives many running-work frames.
export function indexCodevalancheStudioTabUnread(items: readonly { workspaceId: string; conversationId: string }[]): ConversationIndex {
  const unread = new Map<string, Set<string>>()
  for (const item of items) addConversation(unread, item.workspaceId, item.conversationId)
  return unread
}

/** A reply and a question in the same conversation count once, in both the project and its task tab. */
export function buildCodevalancheStudioProjectTabStatuses(input: {
  running: readonly RunningItem[]
  unread: ConversationIndex
}) {
  const projects = new Map<string, CodevalancheStudioProjectTabStatus>()
  for (const [id, ids] of input.unread) projects.set(id, { waiting: ids.size, errors: 0, working: false })
  const projectQuestions = new Map<string, Set<string>>()
  const taskQuestions = new Map<string, Set<string>>()
  const working = new Map<string, Set<string>>()
  for (const item of input.running) {
    const workspaceId = item.workspaceId?.trim()
    if (!workspaceId || (!item.needsAttention && item.liveness !== "live")) continue
    const status = projects.get(workspaceId) ?? { waiting: 0, errors: 0, working: false }
    if (item.needsAttention) {
      // A project-wide question can lack a conversation. Never bind its fallback key to a task.
      const id = item.conversationId?.trim() || workspaceId
      if (!input.unread.get(workspaceId)?.has(id) && !projectQuestions.get(workspaceId)?.has(id)) status.waiting++
      addConversation(projectQuestions, workspaceId, id)
    } else {
      status.working = true
    }
    if (item.workspaceId === workspaceId && item.conversationId) {
      addConversation(item.needsAttention ? taskQuestions : working, workspaceId, item.conversationId)
    }
    projects.set(workspaceId, status)
  }
  function taskStatusOf({ workspaceId, conversationId }: CodevalancheStudioProjectTab): CodevalancheStudioProjectTabStatus {
    if (!conversationId) return CODEVALANCHE_STUDIO_PROJECT_TAB_IDLE
    const waiting = input.unread.get(workspaceId)?.has(conversationId) || taskQuestions.get(workspaceId)?.has(conversationId)
    return { waiting: waiting ? 1 : 0, errors: 0, working: working.get(workspaceId)?.has(conversationId) ?? false }
  }
  return { projects, taskStatusOf }
}

/** What Home's title says: everything waiting anywhere, projects without a tab included. */
export function countCodevalancheStudioProjectTabsWaiting(statuses: Iterable<CodevalancheStudioProjectTabStatus>): number {
  let total = 0
  for (const status of statuses) total += status.waiting + status.errors
  return total
}

/**
 * Drumul zilei (28 Nov 2026): two open tabs whose names start the same
 * ("Examen Z1 mx00ab12", "Examen Z1 mx00cd34") used to ellipsize into the
 * same "Examen Z1 mx00…". Each name is cut where it stops matching its
 * closest neighbour: the head shrinks to an ellipsis and the tail keeps its
 * room, so the part that tells the tabs apart stays on screen. Names nothing else
 * shares, and exact duplicates (nothing in the name tells them apart), stay
 * whole: `tail` is "".
 */
export function splitCodevalancheStudioTabNames(names: readonly string[]): { head: string; tail: string }[] {
  return names.map((name, index) => {
    let shared = 0
    for (const [other, otherName] of names.entries()) {
      if (other === index || otherName === name) continue
      let same = 0
      while (same < name.length && same < otherName.length && name[same] === otherName[same]) same++
      shared = Math.max(shared, same)
    }
    if (shared < 4 || shared >= name.length) return { head: name, tail: "" }
    // The tail starts at the first difference ("ab12" of "mx00ab12"), or at its word when the word differs from its first letters ("Z2").
    const wordStart = Math.max(name.lastIndexOf(" ", shared - 1) + 1, 0)
    let cut = shared - wordStart <= 1 && wordStart > 0 ? wordStart : shared
    while (name[cut] === " ") cut++
    return { head: name.slice(0, cut), tail: name.slice(cut) }
  })
}

/**
 * Drumul zilei (28 Nov 2026): two open projects with exactly the same name read
 * the same in the tab bar, because the name has nothing that differs. A repeated
 * name gains its folder's name ("Examen · examen-b"), or its last two folders
 * when those names match too. A name no other tab has stays as it is.
 */
export function nameCodevalancheStudioSameNamedTabs(rows: readonly { name: string; folder: string | null }[]): string[] {
  const parts = (folder: string | null) => (folder ?? "").split(/[\\/]+/u).filter(Boolean)
  return rows.map((row, index) => {
    const twins = rows.filter((other, at) => at !== index && other.name === row.name)
    const own = parts(row.folder)
    if (!twins.length || !own.length) return row.name
    const last = (path: string[], count: number) => path.slice(-count).join("/")
    const differs = (count: number) => twins.every((twin) => last(parts(twin.folder), count) !== last(own, count))
    const count = differs(1) ? 1 : differs(2) ? 2 : 0
    return count ? `${row.name} · ${last(own, count)}` : row.name
  })
}

/**
 * The same rule for a list of projects: only names that repeat gain their folder. A folder
 * the app made for itself is named by an internal id, so it tells the person nothing.
 */
export function nameCodevalancheStudioSameNamedProjects<T extends { readonly name: string; readonly rootDir?: string }>(projects: readonly T[]): T[] {
  const names = nameCodevalancheStudioSameNamedTabs(projects.map(({ name, rootDir }) => ({ name, folder: rootDir && !isCodevalancheAppOwnFolder(rootDir) ? rootDir : null })))
  return projects.map((project, index) => names[index] === project.name ? project : { ...project, name: names[index]! })
}
