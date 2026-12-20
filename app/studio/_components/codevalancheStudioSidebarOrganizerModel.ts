import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "../../../lib/codevalanche/workspace/workspaceTypes.ts"
import { readRenamedWebStorageValue } from "../../../lib/ui/codevalancheRenamedWebStorage.ts"
import { sanitizeSidebarProjectExpansion, type CodevalancheStudioSidebarProjectExpansion } from "./codevalancheStudioSidebarProjectExpansion.ts"

/**
 * Sidebar organizer model — the pure half of the sidebar's project list.
 *
 * Conversations sit under their project (or, as "timeline", in one list), plus
 * a dedicated Tasks section for conversations that live outside any project.
 * The custom Group segment was removed (Maintainer, 30 Oct 2026); a stored document
 * that still carries its fields is read without them.
 *
 * Everything here is deliberately free of React and of the network: the
 * sidebar component owns fetching and rendering, this module owns the shapes,
 * the storage codec, and the list arithmetic, so each rule is unit-testable.
 */

export type CodevalancheStudioSidebarProjectView = "by-project" | "timeline"
/**
 * "manual" (owner report 5) orders the project folders and each
 * project's conversations by the user's own drag order; the flat Timeline has
 * no manual order and reads it as "updated".
 */
export type CodevalancheStudioSidebarSortKey = "updated" | "created" | "manual"

export type CodevalancheStudioSidebarOrganizerState = {
  version: 1
  projectView: CodevalancheStudioSidebarProjectView
  sortKey: CodevalancheStudioSidebarSortKey
  projectsSectionCollapsed: boolean
  tasksSectionCollapsed: boolean
  /**
   * The workspace that homes standalone tasks. Remembered so a rename of that
   * workspace does not orphan the Tasks section; `resolveTasksHomeWorkspace`
   * still falls back to the reserved slug/name when the id is stale.
   */
  tasksHomeWorkspaceId: string | null
  /** Report 5: project (workspace) ids in the user's drag order. */
  projectOrder?: CodevalancheStudioSidebarManualOrderList
  /** Report 5: per project, the leading conversation ids in the user's drag order. */
  conversationOrder?: Record<string, CodevalancheStudioSidebarManualOrderList>
  /** Global pinned conversations, identified by workspace:conversation, never by conversation id alone. */
  pinnedConversationOrder?: CodevalancheStudioSidebarManualOrderList
  /** #161: open (true) / closed (false) project folders; see codevalancheStudioSidebarProjectExpansion.ts. */
  projectExpansion?: CodevalancheStudioSidebarProjectExpansion
  /** 31 Oct 2026: conversations and goals the person marked done, as workspace:conversation. Nothing closes on its own. */
  closedConversations?: CodevalancheStudioSidebarManualOrderList
  /** f47 (pas 2, lot 5): closed cards that open again on their own at this time (ISO), as workspace:conversation. */
  snoozedConversations?: Record<string, string>
  /** f47 labels: the labels the person put on a card, as workspace:conversation -> labels in display order. */
  conversationLabels?: Record<string, CodevalancheStudioConversationLabel[]>
}

/**
 * One remembered drag order. `ids` are drawn first, in this order; a row
 * created AFTER `savedAt` is new and goes above them, and any other row the
 * list does not name -- one that already existed when it was saved -- goes
 * below them, most recent first.
 */
export type CodevalancheStudioSidebarManualOrderList = {
  ids: string[]
  savedAt: string
}

/**
 * Bounds on the remembered drag order. The whole organizer document must stay
 * well inside the store's 200 000-character cap, or EVERY organizer change
 * (groups included) would stop being saved: ~2 500 ids of ~43 characters is
 * about 110 000 characters at most. A save that would pass a bound is
 * REFUSED by the writer, never trimmed; the reader only trims a document this
 * build did not write.
 */
export const CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS = 500
const CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_PROJECTS = 200
export const CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_CONVERSATION_IDS = 2_000

/** Null when the ids are not a list this build would write (malformed, duplicated or over the bound). */
function sanitizeSidebarManualOrderIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS) return null
  const ids = new Set<string>()
  for (const id of value) {
    if (typeof id !== "string" || !id.trim() || id.length > 200 || ids.has(id)) return null
    ids.add(id)
  }
  return [...ids]
}

function sanitizeSidebarManualOrderList(value: unknown): CodevalancheStudioSidebarManualOrderList | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const candidate = value as Partial<CodevalancheStudioSidebarManualOrderList>
  const ids = sanitizeSidebarManualOrderIds(candidate.ids)
  if (!ids || ids.length === 0) return null
  if (typeof candidate.savedAt !== "string" || !Number.isFinite(Date.parse(candidate.savedAt))) return null
  return { ids, savedAt: candidate.savedAt }
}

/** Null when the map is past a bound: the writer refuses such a save rather than dropping a project's order. */
export function sanitizeSidebarConversationOrder(value: unknown): Record<string, CodevalancheStudioSidebarManualOrderList> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const result: Record<string, CodevalancheStudioSidebarManualOrderList> = {}
  let total = 0
  for (const [workspaceId, entry] of Object.entries(value)) {
    if (!workspaceId.trim() || workspaceId.length > 200) continue
    const list = sanitizeSidebarManualOrderList(entry)
    if (!list) continue
    total += list.ids.length
    result[workspaceId] = list
  }
  if (Object.keys(result).length > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_PROJECTS
    || total > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_CONVERSATION_IDS) return null
  return result
}

export const CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY = "codevalanche-studio:sidebar-organizer"

export const CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE: CodevalancheStudioSidebarOrganizerState = {
  version: 1,
  projectView: "by-project",
  sortKey: "updated",
  projectsSectionCollapsed: false,
  tasksSectionCollapsed: false,
  tasksHomeWorkspaceId: null,
}

type OrganizerStorage = Pick<Storage, "getItem" | "setItem">

/** Defensive read: a corrupt or foreign payload degrades to the default state. */
export function readCodevalancheStudioSidebarOrganizerState(
  storage: OrganizerStorage | null | undefined,
): CodevalancheStudioSidebarOrganizerState {
  return readRenamedWebStorageValue({
    storage,
    key: CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY,
    validate: parseCodevalancheStudioSidebarOrganizerState,
  }) ?? CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE
}

/** `null` means "not an organizer document"; the caller substitutes defaults. */
export function parseCodevalancheStudioSidebarOrganizerState(
  raw: string,
): CodevalancheStudioSidebarOrganizerState | null {
  try {
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CodevalancheStudioSidebarOrganizerState>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    // A document over the bounds was not written by this build: its order is
    // ignored as a whole (the sort mode stays), never cut to an arbitrary part.
    const projectOrder = sanitizeSidebarManualOrderList(parsed.projectOrder)
    const pinnedConversationOrder = sanitizeSidebarPinnedConversationOrder(parsed.pinnedConversationOrder)
    const conversationOrder = sanitizeSidebarConversationOrder(parsed.conversationOrder) ?? {}
    const projectExpansion = sanitizeSidebarProjectExpansion(parsed.projectExpansion) ?? {}
    const closedConversations = sanitizeSidebarPinnedConversationOrder(parsed.closedConversations)
    const snoozedConversations = sanitizeSidebarSnoozedConversations(parsed.snoozedConversations, closedConversations)
    const conversationLabels = sanitizeSidebarConversationLabels(parsed.conversationLabels)
    return {
      version: 1,
      projectView: parsed.projectView === "timeline" ? "timeline" : "by-project",
      sortKey: parsed.sortKey === "created" || parsed.sortKey === "manual" ? parsed.sortKey : "updated",
      ...(projectOrder ? { projectOrder } : {}),
      ...(pinnedConversationOrder ? { pinnedConversationOrder } : {}),
      ...(Object.keys(conversationOrder).length > 0 ? { conversationOrder } : {}),
      ...(Object.keys(projectExpansion).length > 0 ? { projectExpansion } : {}),
      ...(closedConversations ? { closedConversations } : {}),
      ...(snoozedConversations ? { snoozedConversations } : {}),
      ...(conversationLabels ? { conversationLabels } : {}),
      projectsSectionCollapsed: parsed.projectsSectionCollapsed === true,
      tasksSectionCollapsed: parsed.tasksSectionCollapsed === true,
      tasksHomeWorkspaceId: typeof parsed.tasksHomeWorkspaceId === "string" && parsed.tasksHomeWorkspaceId.trim()
        ? parsed.tasksHomeWorkspaceId
        : null,
    }
  } catch {
    return null
  }
}

export function writeCodevalancheStudioSidebarOrganizerState(
  storage: OrganizerStorage | null | undefined,
  state: CodevalancheStudioSidebarOrganizerState,
) {
  if (!storage) return
  try {
    storage.setItem(CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Storage quota or privacy mode: organizer preferences simply stay in-memory.
  }
}

export function buildConversationOrganizerKey(workspaceId: string, conversationId: string) {
  return `${workspaceId}:${conversationId}`
}

export function sanitizeSidebarPinnedConversationOrder(value: unknown): CodevalancheStudioSidebarManualOrderList | null {
  const list = sanitizeSidebarManualOrderList(value)
  return list && list.ids.every((id) => id.indexOf(":") > 0 && id.indexOf(":") < id.length - 1) ? list : null
}

/**
 * The reserved home for standalone tasks. A conversation "outside a project"
 * still needs a real workspace to run in (every agent run writes somewhere),
 * so individual tasks live in a dedicated workspace that the sidebar renders
 * as the Tasks section instead of as a project.
 */
export const CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_NAME = "Tasks"
export const CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_SLUG = "tasks"

/**
 * Resolution order: the remembered id wins (it survives a rename of the Tasks
 * workspace); then the workspace whose MANIFEST says it is the reserved Tasks
 * home; then, for installs written before that role existed, the oldest
 * workspace carrying the reserved slug or name. Null means "not created yet".
 *
 * Oldest throughout, so a bootstrap race (2026-09-03, D-3: two "Tasks"
 * workspaces 482 ms apart) resolves to the same one on every machine and every
 * reload. The loser is not orphaned by that choice — it carries the same
 * reserved role, so the Tasks section covers it too; only this pointer, which
 * answers "where does the next task go", is singular.
 */
export function resolveTasksHomeWorkspace(
  workspaces: readonly CodevalancheWorkspaceSummary[],
  rememberedWorkspaceId: string | null,
): CodevalancheWorkspaceSummary | null {
  if (rememberedWorkspaceId) {
    const remembered = workspaces.find((workspace) => workspace.id === rememberedWorkspaceId)
    if (remembered) return remembered
  }
  const oldestFirst = [...workspaces].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
  return oldestFirst.find((workspace) => workspace.reservedRole === "tasks_home")
    || oldestFirst.find((workspace) => workspace.slug === CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_SLUG)
    || oldestFirst.find((workspace) => workspace.name === CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_NAME)
    || null
}

export type CodevalancheStudioSidebarConversationEntry = {
  workspace: CodevalancheWorkspaceSummary
  conversation: CodevalancheWorkspaceConversationSummary
}

/** Pinned rows have one global home, regardless of project. */
export function partitionSidebarConversationEntries(
  entries: readonly CodevalancheStudioSidebarConversationEntry[],
): {
  pinned: CodevalancheStudioSidebarConversationEntry[]
  active: CodevalancheStudioSidebarConversationEntry[]
  archived: CodevalancheStudioSidebarConversationEntry[]
} {
  const result = {
    pinned: [] as CodevalancheStudioSidebarConversationEntry[],
    active: [] as CodevalancheStudioSidebarConversationEntry[],
    archived: [] as CodevalancheStudioSidebarConversationEntry[],
  }
  for (const entry of entries) {
    if (entry.conversation.deletedAt) continue
    if (entry.conversation.archived) result.archived.push(entry)
    else if (entry.conversation.pinned) result.pinned.push(entry)
    else result.active.push(entry)
  }
  return result
}

export function sortSidebarConversationEntries(
  entries: readonly CodevalancheStudioSidebarConversationEntry[],
  sortKey: CodevalancheStudioSidebarSortKey,
): CodevalancheStudioSidebarConversationEntry[] {
  return [...entries].sort((left, right) => {
    const leftValue = sortKey === "created" ? left.conversation.createdAt : left.conversation.updatedAt
    const rightValue = sortKey === "created" ? right.conversation.createdAt : right.conversation.updatedAt
    const leftTime = Date.parse(leftValue)
    const rightTime = Date.parse(rightValue)
    return (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0)
  })
}


/** Marks or unmarks one card as done. A list past its bound is refused (null), never trimmed. */
export function toggleSidebarClosedConversation(
  current: CodevalancheStudioSidebarOrganizerState,
  key: string,
  closed: boolean,
  now: string,
): CodevalancheStudioSidebarOrganizerState | null {
  const ids = (current.closedConversations?.ids ?? []).filter((id) => id !== key)
  if (closed) ids.unshift(key)
  // Any choice the person makes about the card ends its snooze.
  let state = current
  if (current.snoozedConversations?.[key] !== undefined) {
    const { [key]: _ended, ...snoozed } = current.snoozedConversations
    const { snoozedConversations: _all, ...without } = current
    state = Object.keys(snoozed).length ? { ...without, snoozedConversations: snoozed } : without
  }
  if (ids.length === 0) {
    const { closedConversations: _removed, ...rest } = state
    return rest
  }
  const closedConversations = sanitizeSidebarPinnedConversationOrder({ ids, savedAt: now })
  return closedConversations ? { ...state, closedConversations } : null
}

/** Only snoozes of cards still closed, with a readable time; past the bound the whole map is dropped. */
function sanitizeSidebarSnoozedConversations(value: unknown, closed: CodevalancheStudioSidebarManualOrderList | null): Record<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !closed) return null
  const entries = Object.entries(value).filter(([key, until]) =>
    closed.ids.includes(key) && typeof until === "string" && Number.isFinite(Date.parse(until)))
  if (!entries.length || entries.length > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS) return null
  return Object.fromEntries(entries) as Record<string, string>
}

/**
 * f47 (pas 2, lot 5): "Snooze until tomorrow". The card is
 * closed now and opens again on its own at `until`; null when the closed list
 * is past its bound (refused, never trimmed).
 */
export function snoozeSidebarConversation(
  state: CodevalancheStudioSidebarOrganizerState,
  key: string,
  until: string,
  now: string,
): CodevalancheStudioSidebarOrganizerState | null {
  const closed = toggleSidebarClosedConversation(state, key, true, now)
  return closed ? { ...closed, snoozedConversations: { ...closed.snoozedConversations, [key]: until } } : null
}

/**
 * The cards whose snooze is over open again; `nextWakeMs` is when the next one is due, or null.
 * A card whose agent now waits on the person (an approval or a question, `waitingOnYou`) opens
 * at once: a snooze never hides a real request (SNOOZE-24n). Snoozing is refused while a card
 * waits, so any request seen here came after the snooze.
 */
export function wakeSidebarSnoozedConversations(
  state: CodevalancheStudioSidebarOrganizerState,
  nowMs: number,
  waitingOnYou: ReadonlySet<string> = new Set(),
): { state: CodevalancheStudioSidebarOrganizerState; nextWakeMs: number | null } {
  let next = state
  let nextWakeMs: number | null = null
  for (const [key, until] of Object.entries(state.snoozedConversations ?? {})) {
    const due = Date.parse(until)
    if (due <= nowMs || waitingOnYou.has(key)) next = toggleSidebarClosedConversation(next, key, false, new Date(nowMs).toISOString()) ?? next
    else nextWakeMs = nextWakeMs === null ? due : Math.min(nextWakeMs, due)
  }
  return { state: next, nextWakeMs }
}

/**
 * f47 labels: a few fixed labels with their own
 * colour, put on a card from its menu, next to Snooze. Fixed so they read the
 * same in every language and need no typing; each shows as a coloured dot.
 */
export const CODEVALANCHE_STUDIO_CONVERSATION_LABELS = ["important", "review", "waiting", "idea"] as const
export type CodevalancheStudioConversationLabel = (typeof CODEVALANCHE_STUDIO_CONVERSATION_LABELS)[number]
export const CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS = {
  important: "studio.sidebar.label.important",
  review: "studio.sidebar.label.review",
  waiting: "studio.sidebar.label.waiting",
  idea: "studio.sidebar.label.idea",
} as const satisfies Readonly<Record<CodevalancheStudioConversationLabel, string>>

/** Known labels only, once each, in display order; past the bound the whole map is dropped. */
function sanitizeSidebarConversationLabels(value: unknown): Record<string, CodevalancheStudioConversationLabel[]> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const entries: [string, CodevalancheStudioConversationLabel[]][] = []
  for (const [key, labels] of Object.entries(value)) {
    if (!key.includes(":") || !Array.isArray(labels)) continue
    const known = CODEVALANCHE_STUDIO_CONVERSATION_LABELS.filter(label => labels.includes(label))
    if (known.length) entries.push([key, known])
  }
  if (!entries.length || entries.length > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS) return null
  return Object.fromEntries(entries)
}

/** Puts the label on the card, or takes it off when it is there; refused (null) past the bound. */
export function toggleSidebarConversationLabel(
  state: CodevalancheStudioSidebarOrganizerState,
  key: string,
  label: CodevalancheStudioConversationLabel,
): CodevalancheStudioSidebarOrganizerState | null {
  const current = state.conversationLabels?.[key] ?? []
  const next = current.includes(label) ? current.filter(item => item !== label)
    : CODEVALANCHE_STUDIO_CONVERSATION_LABELS.filter(item => item === label || current.includes(item))
  const { [key]: _old, ...others } = state.conversationLabels ?? {}
  const labels = next.length ? { ...others, [key]: next } : others
  if (Object.keys(labels).length > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS) return null
  const { conversationLabels: _all, ...rest } = state
  return Object.keys(labels).length ? { ...rest, conversationLabels: labels } : rest
}

/** Tomorrow at 09:00 on this computer's clock. */
export function codevalancheStudioSnoozeUntilTomorrow(now: Date): string {
  const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0)
  return until.toISOString()
}
