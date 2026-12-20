import { useSyncExternalStore } from "react"

/**
 * The order the left bar's TASKS shows a project's conversations in, the Coordinator first
 * (SPEC-DECISIONS §4): the task pane's conversation picker lists them the same way. Published by
 * the left bar while it shows the project; a project it does not show has no order here.
 */
export type CodevalancheStudioTaskOrderRow = { id: string; title: string }

let orders: ReadonlyMap<string, readonly CodevalancheStudioTaskOrderRow[]> = new Map()
const listeners = new Set<() => void>()

export function publishCodevalancheStudioTaskOrder(workspaceId: string, rows: readonly CodevalancheStudioTaskOrderRow[] | null) {
  if (!workspaceId) return
  const current = orders.get(workspaceId)
  if (rows && current && current.length === rows.length && current.every((row, index) => row.id === rows[index]!.id && row.title === rows[index]!.title)) return
  if (!rows && !current) return
  const next = new Map(orders)
  if (rows) next.set(workspaceId, rows); else next.delete(workspaceId)
  orders = next
  for (const listener of listeners) listener()
}

export function readCodevalancheStudioTaskOrder(workspaceId: string): readonly CodevalancheStudioTaskOrderRow[] | null {
  return orders.get(workspaceId) ?? null
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const EMPTY: ReadonlyMap<string, readonly CodevalancheStudioTaskOrderRow[]> = new Map()

export function useCodevalancheStudioTaskOrder(workspaceId: string): readonly CodevalancheStudioTaskOrderRow[] | null {
  const all = useSyncExternalStore(subscribe, () => orders, () => EMPTY)
  return all.get(workspaceId) ?? null
}

/**
 * The picker's rows: the left bar's order when it has published one, else the Coordinator first and
 * then the project's conversations newest first (the list's default, "One list, newest first").
 */
export function resolveCodevalancheStudioPickerRows(input: {
  published: readonly CodevalancheStudioTaskOrderRow[] | null
  coordinatorId: string | null
  coordinatorTitle: string
  conversations: readonly { id: string; title: string; updatedAt?: string | null; archived?: boolean; coordinatorIntent?: unknown }[]
}): CodevalancheStudioTaskOrderRow[] {
  const coordinator = input.coordinatorId ? [{ id: input.coordinatorId, title: input.coordinatorTitle }] : []
  if (input.published?.length) {
    const rest = input.published.filter(row => row.id !== input.coordinatorId)
    return [...coordinator, ...rest]
  }
  const rows = input.conversations
    .filter(row => row.id !== input.coordinatorId && !row.archived && !row.coordinatorIntent)
    .slice()
    .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
    .map(row => ({ id: row.id, title: row.title }))
  return [...coordinator, ...rows]
}

/** The picker's rows without the Coordinator when it is already on screen in the other pane. */
export function omitCodevalancheStudioPickerCoordinator<T extends { id: string }>(rows: readonly T[], coordinatorId: string | null, shownBeside: boolean): T[] {
  return shownBeside && coordinatorId ? rows.filter(row => row.id !== coordinatorId) : rows.slice()
}
