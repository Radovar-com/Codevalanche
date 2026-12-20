import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "../../../lib/codevalanche/workspace/workspaceTypes.ts"
import { buildCodevalancheStudioSidebarConversationList } from "./codevalancheStudioSidebarListModel.ts"
import {
  CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS,
  buildConversationOrganizerKey,
  sanitizeSidebarPinnedConversationOrder,
  sanitizeSidebarConversationOrder,
  type CodevalancheStudioSidebarManualOrderList,
  type CodevalancheStudioSidebarOrganizerState,
  type CodevalancheStudioSidebarSortKey,
  type CodevalancheStudioSidebarConversationEntry,
} from "./codevalancheStudioSidebarOrganizerModel.ts"

/**
 * Owner report 5: the user drags project folders, and the conversations inside
 * a project, into an order of their own. Pure: the sidebar owns gestures and
 * persistence, this module owns the arithmetic.
 *
 * THE RULE in "manual" mode, per list: the saved ids keep their place; a row
 * created AFTER the save (a new project, a new conversation) comes first,
 * newest first, so new work lands at the top the way it always has; any other
 * row the save does not name -- it already existed then -- follows the saved
 * ones, most recent first. Every other sort mode is untouched: the order is
 * remembered, not applied.
 *
 * Only what the user can SEE is reorderable: the leading rows of a list that
 * are on screen in their own order (a list collapsed behind "Show more" keeps
 * its hidden tail, and the active row appended after it is not part of the
 * run). A move never pushes a row out of sight or shuffles rows nobody sees.
 */

/** The keyboard alternative of a sidebar reorder. */
export const CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS = "Alt+ArrowUp Alt+ArrowDown"
/** How far the pointer moves from the press on a row before it becomes a drag; below it the gesture is still a click. */
export const CODEVALANCHE_STUDIO_SIDEBAR_REORDER_DRAG_THRESHOLD_PX = 4

type Row = { id: string; createdAt: string; updatedAt: string }

function timeOf(value: string) {
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

const byRecency = <T extends { updatedAt: string }>(left: T, right: T) => timeOf(right.updatedAt) - timeOf(left.updatedAt)

/** A TOTAL recency order (ties by id), so the planner and the renderer agree on every tie. */
function compareManualRecency(left: Row, right: Row) {
  return byRecency(left, right) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

/** Created chat order: newest creation first, then recency and stable identity. */
function compareConversationCreation(left: Row, right: Row) {
  return timeOf(right.createdAt) - timeOf(left.createdAt) || compareManualRecency(left, right)
}
export function applyCodevalancheStudioSidebarManualOrder<T extends Row>(input: {
  /** In the list's ordinary recency order. */
  items: readonly T[]
  order: CodevalancheStudioSidebarManualOrderList | undefined
}): T[] {
  const order = input.order
  if (!order || order.ids.length === 0) return [...input.items]
  const rank = new Map(order.ids.map((id, index) => [id, index] as const))
  const savedAtMs = timeOf(order.savedAt)
  const unplaced = input.items.filter((item) => !rank.has(item.id)).sort(compareManualRecency)
  const placed = input.items.filter((item) => rank.has(item.id)).sort((left, right) => rank.get(left.id)! - rank.get(right.id)!)
  return [
    ...unplaced.filter((item) => timeOf(item.createdAt) > savedAtMs),
    ...placed,
    ...unplaced.filter((item) => timeOf(item.createdAt) <= savedAtMs),
  ]
}

/** Pinned projects first, as before; within each half, recency or the manual order. */
export function orderCodevalancheStudioSidebarProjects(input: {
  workspaces: readonly CodevalancheWorkspaceSummary[]
  pinnedProjectIds: Readonly<Record<string, true>>
  sortKey: CodevalancheStudioSidebarSortKey
  projectOrder: CodevalancheStudioSidebarManualOrderList | undefined
}): CodevalancheWorkspaceSummary[] {
  const recency = input.workspaces.slice().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const order = input.sortKey === "manual" ? input.projectOrder : undefined
  const pinned = recency.filter((workspace) => input.pinnedProjectIds[workspace.id] === true)
  const rest = recency.filter((workspace) => input.pinnedProjectIds[workspace.id] !== true)
  return [
    ...applyCodevalancheStudioSidebarManualOrder({ items: pinned, order }),
    ...applyCodevalancheStudioSidebarManualOrder({ items: rest, order }),
  ]
}

export function orderCodevalancheStudioSidebarProjectConversations(input: {
  conversations: readonly CodevalancheWorkspaceConversationSummary[]
  sortKey: CodevalancheStudioSidebarSortKey
  order: CodevalancheStudioSidebarManualOrderList | undefined
}): CodevalancheWorkspaceConversationSummary[] {
  return applyCodevalancheStudioSidebarManualOrder({
    items: input.conversations.slice().sort(input.sortKey === "created" ? compareConversationCreation : byRecency),
    order: input.sortKey === "manual" ? input.order : undefined,
  })
}

export function orderCodevalancheStudioSidebarPinnedConversations(input: {
  entries: readonly CodevalancheStudioSidebarConversationEntry[]
  sortKey: CodevalancheStudioSidebarSortKey
  order: CodevalancheStudioSidebarManualOrderList | undefined
}): CodevalancheStudioSidebarConversationEntry[] {
  const rows = input.entries.map((entry) => ({
    ...entry.conversation, id: buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id), entry,
  })).sort(input.sortKey === "created" ? compareConversationCreation : byRecency)
  return applyCodevalancheStudioSidebarManualOrder({ items: rows, order: input.sortKey === "manual" ? input.order : undefined })
    .map((row) => row.entry)
}

export function withCodevalancheStudioSidebarPinnedConversationOrder(
  state: CodevalancheStudioSidebarOrganizerState, list: CodevalancheStudioSidebarManualOrderList,
  observedIds: readonly string[] = list.ids,
): CodevalancheStudioSidebarOrganizerState | null {
  // Global metadata arrives per workspace. Reordering the rows already read
  // must not erase the remembered places of workspaces still being read.
  const observed = new Set(observedIds)
  const unobserved = new Set((state.pinnedConversationOrder?.ids ?? []).filter((id) => !observed.has(id)))
  const next = [...list.ids]
  const ids: string[] = []
  for (const id of state.pinnedConversationOrder?.ids ?? []) {
    if (unobserved.has(id)) ids.push(id)
    else if (next.length) ids.push(next.shift()!)
  }
  ids.push(...next)
  const pinnedConversationOrder = sanitizeSidebarPinnedConversationOrder({ ...list, ids })
  return pinnedConversationOrder ? { ...state, sortKey: "manual", pinnedConversationOrder } : null
}

/** How many leading rows are on screen in the list's own order. */
export function countCodevalancheStudioSidebarContiguousPrefix(
  visible: readonly { id: string }[], all: readonly { id: string }[],
): number {
  let count = 0
  while (count < visible.length && count < all.length && visible[count]!.id === all[count]!.id) count += 1
  return count
}

/** A list as the user can reorder it: every row in display order, and how many lead on screen. */
export type CodevalancheStudioSidebarReorderableList<T extends Row = Row> = { rows: T[]; reorderable: number }

export function buildCodevalancheStudioSidebarReorderableConversations(input: {
  /** The project's list as displayed (pinned rows are drawn in the Pinned section and left out here). */
  conversations: readonly CodevalancheWorkspaceConversationSummary[]
  expanded: boolean
  activeConversationId: string
}): CodevalancheStudioSidebarReorderableList<CodevalancheWorkspaceConversationSummary> {
  const rows = input.conversations.filter((conversation) => !conversation.pinned)
  const { visible } = buildCodevalancheStudioSidebarConversationList({
    conversations: rows, expanded: input.expanded, activeConversationId: input.activeConversationId,
  })
  return { rows, reorderable: countCodevalancheStudioSidebarContiguousPrefix(visible, rows) }
}

/** Pinned and unpinned projects are two lists: a project never moves across the line. */
export function buildCodevalancheStudioSidebarReorderableProjects(input: {
  ordered: readonly CodevalancheWorkspaceSummary[]
  visible: readonly CodevalancheWorkspaceSummary[]
  pinnedProjectIds: Readonly<Record<string, true>>
}): CodevalancheStudioSidebarReorderableList<CodevalancheWorkspaceSummary>[] {
  const onScreen = countCodevalancheStudioSidebarContiguousPrefix(input.visible, input.ordered)
  const pinned = input.ordered.filter((workspace) => input.pinnedProjectIds[workspace.id] === true)
  const rest = input.ordered.filter((workspace) => input.pinnedProjectIds[workspace.id] !== true)
  return [
    { rows: pinned, reorderable: Math.min(onScreen, pinned.length) },
    { rows: rest, reorderable: Math.max(0, onScreen - pinned.length) },
  ]
}

/** The reorderable ids of a list. */
export function readCodevalancheStudioSidebarReorderableIds(list: CodevalancheStudioSidebarReorderableList): string[] {
  return list.rows.slice(0, list.reorderable).map((row) => row.id)
}

/** The list after moving `id` to `toIndex`; null when that is not a move. */
export function moveCodevalancheStudioSidebarOrderedId(ids: readonly string[], id: string, toIndex: number): string[] | null {
  const from = ids.indexOf(id)
  // NaN and fractions pass every comparison below and splice(NaN) means 0.
  if (from < 0 || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= ids.length || toIndex === from) return null
  const next = ids.filter((candidate) => candidate !== id)
  next.splice(toIndex, 0, id)
  return next
}

/**
 * Where a drop on `targetId` puts `id`: before or after the target, in the
 * list as it reads BEFORE the move.
 */
export function resolveCodevalancheStudioSidebarDropIndex(
  ids: readonly string[], id: string, targetId: string, position: "before" | "after",
): number {
  const from = ids.indexOf(id)
  const target = ids.indexOf(targetId)
  if (from < 0 || target < 0) return -1
  const insertAt = position === "before" ? target : target + 1
  return insertAt > from ? insertAt - 1 : insertAt
}

/**
 * What a gesture asks to save. `none`: not a move (an edge, a row off screen,
 * the same place). `refused`: a move this document cannot hold -- the caller
 * says so and shows nothing as saved.
 */
export type CodevalancheStudioSidebarReorderPlan =
  | { kind: "none" }
  | { kind: "refused" }
  | { kind: "save"; list: CodevalancheStudioSidebarManualOrderList }

const NONE = { kind: "none" } as const
const REFUSED = { kind: "refused" } as const

/** Late enough that every row on screen counts as existing, even one stamped a moment ahead of this clock. */
function resolveSavedAt(rows: readonly Row[], nowMs: number) {
  return new Date(Math.max(nowMs, ...rows.map((row) => timeOf(row.createdAt)))).toISOString()
}

export function planCodevalancheStudioSidebarConversationMove(input: {
  list: CodevalancheStudioSidebarReorderableList
  id: string
  toIndex: number
  nowMs: number
}): CodevalancheStudioSidebarReorderPlan {
  const { rows, reorderable } = input.list
  const moved = moveCodevalancheStudioSidebarOrderedId(readCodevalancheStudioSidebarReorderableIds(input.list), input.id, input.toIndex)
  if (!moved) return NONE
  const desired = [...moved, ...rows.slice(reorderable).map((row) => row.id)]
  // The rows after the saved ids are drawn most recent first. So the saved ids
  // are the shortest head after which `desired` already reads in that order --
  // which keeps a long project's document small -- but never fewer than the
  // rows on screen (up to the bound), so an agent touching another
  // conversation does not move a row the user placed.
  const rank = new Map(rows.slice().sort(compareManualRecency).map((row, index) => [row.id, index] as const))
  let tailStart = desired.length - 1
  while (tailStart > 0 && rank.get(desired[tailStart - 1]!)! < rank.get(desired[tailStart]!)!) tailStart -= 1
  const keep = Math.max(Math.max(tailStart, 0), Math.min(reorderable, CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS))
  if (keep > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS) return REFUSED
  return { kind: "save", list: { ids: desired.slice(0, keep), savedAt: resolveSavedAt(rows, input.nowMs) } }
}

/** Every project in display order is saved: a project list is short, and the order is then exact. */
export function planCodevalancheStudioSidebarProjectMove(input: {
  groups: readonly CodevalancheStudioSidebarReorderableList[]
  id: string
  toIndex: number
  nowMs: number
}): CodevalancheStudioSidebarReorderPlan {
  const group = input.groups.find((candidate) => readCodevalancheStudioSidebarReorderableIds(candidate).includes(input.id))
  if (!group) return NONE
  const moved = moveCodevalancheStudioSidebarOrderedId(readCodevalancheStudioSidebarReorderableIds(group), input.id, input.toIndex)
  if (!moved) return NONE
  const desired = input.groups.flatMap((candidate) => candidate === group
    ? [...moved, ...candidate.rows.slice(candidate.reorderable).map((row) => row.id)]
    : candidate.rows.map((row) => row.id))
  if (desired.length > CODEVALANCHE_STUDIO_SIDEBAR_MANUAL_ORDER_MAX_IDS) return REFUSED
  return { kind: "save", list: { ids: desired, savedAt: resolveSavedAt(input.groups.flatMap((candidate) => candidate.rows), input.nowMs) } }
}

export function withCodevalancheStudioSidebarProjectOrder(
  state: CodevalancheStudioSidebarOrganizerState,
  list: CodevalancheStudioSidebarManualOrderList,
): CodevalancheStudioSidebarOrganizerState {
  return { ...state, sortKey: "manual", projectOrder: list }
}

/**
 * Drops the orders of projects that no longer exist; null when the document
 * would pass its bounds -- the save is then refused, and no other project's
 * order is ever dropped to make room.
 */
export function withCodevalancheStudioSidebarConversationOrder(
  state: CodevalancheStudioSidebarOrganizerState,
  workspaceId: string,
  list: CodevalancheStudioSidebarManualOrderList,
  liveWorkspaceIds: readonly string[],
): CodevalancheStudioSidebarOrganizerState | null {
  const live = new Set(liveWorkspaceIds)
  const kept = Object.entries(state.conversationOrder ?? {}).filter(([id]) => id !== workspaceId && live.has(id))
  const conversationOrder = sanitizeSidebarConversationOrder({ ...Object.fromEntries(kept), [workspaceId]: list })
  if (!conversationOrder || !conversationOrder[workspaceId]) return null
  return { ...state, sortKey: "manual", conversationOrder }
}
