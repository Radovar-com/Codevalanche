import type { CodevalancheStudioProjectTabStatus } from "./codevalancheStudioProjectTabsModel.ts"

/**
 * What the two boards behind the sidebar's "Proiecte" and "Conversații" show
 * (Maintainer, 2 Nov 2026, prototype v12). Pure: the components hand in the facts
 * they already hold for the sidebar's own cards.
 */
/** "coordinator" and "archived": owner, 10 Nov 2026 (Missions → Projects). */
export type CodevalancheStudioProjectBoardFilter = "all" | "waiting" | "working" | "favorites" | "coordinator" | "archived"
export type CodevalancheStudioProjectBoardSort = "active" | "name"
export type CodevalancheStudioConversationBoardFilter = "all" | "waiting" | "working" | "claude" | "chatgpt"
export type CodevalancheStudioConversationBoardSort = "newest" | "name"
export type CodevalancheStudioBoardActivity = "now" | "today" | "week" | "quiet"
export type CodevalancheStudioConversationBoardGroup = "waiting" | "today" | "week" | "older"

export type CodevalancheStudioProjectBoardItem = {
  readonly id: string
  readonly name: string
  readonly status: CodevalancheStudioProjectTabStatus
  readonly favorite: boolean
  readonly lastActivityAt: string | null
  /** Its coordinator is on (a stopped one does not count). */
  readonly coordinator?: boolean
  /** Archived from Project settings: listed only under "Archived". */
  readonly archived?: boolean
}

export type CodevalancheStudioConversationBoardItem = {
  readonly title: string
  readonly updatedAt: string
  readonly waiting: boolean
  readonly working: boolean
  readonly provider: string | null
}

type CodevalancheStudioOpenBoardKind = "project" | "task" | "mission"
export type CodevalancheStudioOpenBoardFilter = "all" | CodevalancheStudioOpenBoardKind

export type CodevalancheStudioOpenBoardItem = {
  readonly key: string
  readonly kind: CodevalancheStudioOpenBoardKind
  readonly title: string
  /** The project a task or a mission lives in; null for a project and for a task of no project. */
  readonly projectName: string | null
  readonly at: string | null
}

const OPEN_BOARD_LIMIT = 200

/** The page behind "+": newest first, whatever kind, and the search reads the project's name too. */
export function listCodevalancheStudioOpenBoard<T extends CodevalancheStudioOpenBoardItem>(items: readonly T[], input: { filter: CodevalancheStudioOpenBoardFilter; search: string }): T[] {
  return items.filter((item) => (input.filter === "all" || item.kind === input.filter) && matchesSearch(`${item.title} ${item.projectName ?? ""}`, input.search))
    .sort((a, b) => timeOf(b.at) - timeOf(a.at) || a.title.localeCompare(b.title))
    .slice(0, OPEN_BOARD_LIMIT)
}

const NOW_MS = 10 * 60 * 1000
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

function matchesSearch(text: string, search: string): boolean {
  const needle = search.trim().toLocaleLowerCase()
  return !needle || text.toLocaleLowerCase().includes(needle)
}

function timeOf(iso: string | null): number {
  const value = iso ? Date.parse(iso) : Number.NaN
  return Number.isNaN(value) ? 0 : value
}

function isSameLocalDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString()
}

/** The newest of the given moments; a project's own row is only one of them. */
export function latestCodevalancheStudioBoardActivity(moments: readonly (string | null | undefined)[]): string | null {
  let latest: string | null = null
  for (const moment of moments) {
    if (moment && timeOf(moment) > timeOf(latest)) latest = moment
  }
  return latest
}

export function classifyCodevalancheStudioBoardActivity(iso: string | null, nowMs: number): CodevalancheStudioBoardActivity {
  const at = timeOf(iso)
  if (nowMs - at < NOW_MS) return "now"
  if (isSameLocalDay(at, nowMs)) return "today"
  return nowMs - at < WEEK_MS ? "week" : "quiet"
}

export function matchesCodevalancheStudioProjectBoardFilter(item: CodevalancheStudioProjectBoardItem, filter: CodevalancheStudioProjectBoardFilter): boolean {
  // An archived project is out of every list but its own.
  if (filter === "archived") return item.archived === true
  if (item.archived) return false
  switch (filter) {
    case "all": return true
    case "waiting": return item.status.waiting > 0 || item.status.errors > 0
    case "working": return item.status.working
    case "favorites": return item.favorite
    case "coordinator": return item.coordinator === true
  }
}

export function listCodevalancheStudioProjectBoard<T extends CodevalancheStudioProjectBoardItem>(items: readonly T[], input: {
  readonly filter: CodevalancheStudioProjectBoardFilter
  readonly sort: CodevalancheStudioProjectBoardSort
  readonly search: string
}): T[] {
  const byName = (a: T, b: T) => a.name.localeCompare(b.name)
  return items
    .filter((item) => matchesCodevalancheStudioProjectBoardFilter(item, input.filter) && matchesSearch(item.name, input.search))
    .sort(input.sort === "name" ? byName : (a, b) => timeOf(b.lastActivityAt) - timeOf(a.lastActivityAt) || byName(a, b))
}

export function matchesCodevalancheStudioConversationBoardFilter(item: CodevalancheStudioConversationBoardItem, filter: CodevalancheStudioConversationBoardFilter): boolean {
  switch (filter) {
    case "all": return true
    case "waiting": return item.waiting
    case "working": return item.working
    case "claude": return item.provider === "anthropic" || item.provider === "anthropic-cli"
    case "chatgpt": return item.provider === "codex" || item.provider === "openai"
  }
}

export function listCodevalancheStudioConversationBoard<T extends CodevalancheStudioConversationBoardItem>(items: readonly T[], input: {
  readonly filter: CodevalancheStudioConversationBoardFilter
  readonly sort: CodevalancheStudioConversationBoardSort
  readonly search: string
}): T[] {
  return items
    .filter((item) => matchesCodevalancheStudioConversationBoardFilter(item, input.filter) && matchesSearch(item.title, input.search))
    .sort(input.sort === "name"
      ? (a, b) => a.title.localeCompare(b.title)
      : (a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt) || a.title.localeCompare(b.title))
}

/** Each conversation once: waiting beats its date, as on the prototype's board. */
export function groupCodevalancheStudioConversationBoard<T extends CodevalancheStudioConversationBoardItem>(items: readonly T[], nowMs: number) {
  const groups = new Map<CodevalancheStudioConversationBoardGroup, T[]>()
  for (const item of items) {
    const activity = classifyCodevalancheStudioBoardActivity(item.updatedAt, nowMs)
    const group = item.waiting ? "waiting" : activity === "now" || activity === "today" ? "today" : activity === "week" ? "week" : "older"
    groups.set(group, [...(groups.get(group) ?? []), item])
  }
  return (["waiting", "today", "week", "older"] as const).flatMap((group) => {
    const members = groups.get(group)
    return members ? [{ group, items: members }] : []
  })
}
