/**
 * The sidebar's rows as the keyboard sees them: ALL of them, mounted or not.
 *
 * WHY THIS EXISTS. The roving-focus handler used to ask the DOM which rows exist
 * (`querySelectorAll`), which was the same question as "which rows are in the list" for as
 * long as every row was mounted. A list that mounts only the rows near the viewport
 * (codevalancheStudioSidebarRowWindow.ts) breaks that equivalence: ArrowDown from the last
 * mounted row would find no next row and stop, and End would land on the last row that
 * happens to be mounted instead of the last conversation. A windowed list therefore
 * registers here, under the key written on its container, the ids of every row it holds
 * and a way to mount one; the walk below merges those with the rows that are in the DOM,
 * in document order.
 *
 * A list that is not windowed never registers a thing and is read from the DOM exactly as
 * before, so a short list behaves byte for byte as it always did.
 */

import { CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE, CODEVALANCHE_SIDEBAR_ROW_SELECTOR } from "./codevalancheStudioSidebarRovingFocus.ts"

/** On the container of a windowed list; its value is the list's key in the registry. */
export const CODEVALANCHE_SIDEBAR_ROW_WINDOW_ATTRIBUTE = "data-sidebar-row-window"
export const CODEVALANCHE_SIDEBAR_ROW_WINDOW_SELECTOR = `[${CODEVALANCHE_SIDEBAR_ROW_WINDOW_ATTRIBUTE}]`

type CodevalancheSidebarRowRegistration = {
  /** Row ids of the WHOLE list in display order, mounted or not (the value of the row attribute). */
  rowIds: () => readonly string[]
  /** Mounts the row if it is not mounted and moves keyboard focus to it. */
  reveal: (rowId: string) => void
}

export type CodevalancheSidebarRowRegistry = {
  register: (listKey: string, registration: CodevalancheSidebarRowRegistration) => () => void
  get: (listKey: string) => CodevalancheSidebarRowRegistration | undefined
}

export function createCodevalancheSidebarRowRegistry(): CodevalancheSidebarRowRegistry {
  const lists = new Map<string, CodevalancheSidebarRowRegistration>()
  return {
    register(listKey, registration) {
      lists.set(listKey, registration)
      return () => {
        // A newer registration under the same key (a remount in the same commit) must survive an older cleanup.
        if (lists.get(listKey) === registration) lists.delete(listKey)
      }
    },
    get: (listKey) => lists.get(listKey),
  }
}

export type CodevalancheSidebarLogicalRow = {
  id: string
  /** The windowed list that owns the row, or null for a row that is simply in the DOM. */
  listKey: string | null
  /** The mounted row (the link carrying the row attribute), or null while the row is not mounted. */
  element: HTMLElement | null
}

/** The slice of the DOM this walk needs, so a test can hand it plain objects. */
export type CodevalancheSidebarLogicalRowsContainer = Pick<ParentNode, "querySelectorAll">

/**
 * Every row of the sidebar in display order. Rows of a registered windowed list come from its registration
 * (each paired with its mounted element, when it has one); every other row comes from the DOM.
 */
export function collectCodevalancheSidebarLogicalRows(
  container: CodevalancheSidebarLogicalRowsContainer,
  registry: Pick<CodevalancheSidebarRowRegistry, "get"> | null,
): CodevalancheSidebarLogicalRow[] {
  const nodes = container.querySelectorAll<HTMLElement>(`${CODEVALANCHE_SIDEBAR_ROW_SELECTOR}, ${CODEVALANCHE_SIDEBAR_ROW_WINDOW_SELECTOR}`)
  const rows: CodevalancheSidebarLogicalRow[] = []
  let windowed: HTMLElement | null = null
  for (const node of Array.from(nodes)) {
    // Collapsed project content stays mounted for its transition, but cannot receive focus.
    if (node.closest?.("[inert]")) continue
    const listKey = node.getAttribute(CODEVALANCHE_SIDEBAR_ROW_WINDOW_ATTRIBUTE)
    if (listKey !== null) {
      const registration = registry?.get(listKey)
      if (!registration) {
        // Unregistered: its mounted rows are read as plain DOM rows below.
        windowed = null
        continue
      }
      const mounted = new Map<string, HTMLElement>()
      for (const row of Array.from(node.querySelectorAll<HTMLElement>(CODEVALANCHE_SIDEBAR_ROW_SELECTOR))) {
        const id = row.getAttribute(CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE) ?? ""
        if (!mounted.has(id)) mounted.set(id, row)
      }
      for (const id of registration.rowIds()) rows.push({ id, listKey, element: mounted.get(id) ?? null })
      windowed = node
      continue
    }
    if (windowed && windowed.contains(node)) continue
    rows.push({ id: node.getAttribute(CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE) ?? "", listKey: null, element: node })
  }
  return rows
}

/** Moves focus to a logical row: straight to its element when mounted, otherwise through its list. */
export function focusCodevalancheSidebarLogicalRow(
  row: CodevalancheSidebarLogicalRow,
  registry: Pick<CodevalancheSidebarRowRegistry, "get"> | null,
): void {
  if (row.element) {
    row.element.focus()
    return
  }
  if (row.listKey !== null) registry?.get(row.listKey)?.reveal(row.id)
}
