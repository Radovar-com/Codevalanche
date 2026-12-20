/**
 * Keyboard navigation for the conversation sidebar.
 *
 * WHAT WAS MEASURED. Every conversation row in the sidebar is a `<Link>`, and
 * a link is tabbable. A user with twenty conversations open reaches the
 * composer by pressing Tab twenty-odd times, and there was no arrow-key
 * handler anywhere in the sidebar to offer anything better. The fix is the
 * pattern the ARIA practices call a roving tabindex: the list holds ONE stop
 * in the tab sequence, and the arrows move within it.
 *
 * WHY THE MOVE IS SEPARATED FROM THE DOM. The decision — "which row does this
 * key select" — is arithmetic, and arithmetic is where the off-by-ones live.
 * It is a pure function here so it can be tested exhaustively without a
 * browser, and the DOM adapter is thin enough to read in one sitting.
 *
 * WHY IT DOES NOT WRAP. Home and End exist for the ends of a list. An
 * ArrowDown that silently teleports from the last conversation to the first
 * loses a user who is counting rows, and there is no cue that it happened.
 */

/** Marks a row as a stop for the arrow keys; its value is the row's id. */
export const CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE = "data-codevalanche-sidebar-row"

export const CODEVALANCHE_SIDEBAR_ROW_SELECTOR = `[${CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE}]`

/**
 * The row index a key should move focus to, or null when the key is not ours
 * or the move would not go anywhere.
 *
 * Returning null for a no-op is deliberate: a handler that swallows ArrowDown
 * at the bottom of the list also swallows the page scroll the user was
 * actually asking for.
 *
 * `currentIndex` is -1 when focus is somewhere in the sidebar that is not a
 * row — on "New task", say. ArrowDown then enters the list at the top and
 * ArrowUp at the bottom, which is what the keys already mean everywhere else,
 * and it is what keeps the list reachable when no conversation is selected and
 * therefore no row is in the tab order.
 */
export function resolveCodevalancheSidebarRovingTarget(input: {
  key: string
  currentIndex: number
  rowCount: number
}): number | null {
  const { key, currentIndex, rowCount } = input
  if (rowCount <= 0) return null
  const last = rowCount - 1

  if (key === "Home") return currentIndex === 0 ? null : 0
  if (key === "End") return currentIndex === last ? null : last
  if (key === "ArrowDown") {
    if (currentIndex < 0) return 0
    return currentIndex >= last ? null : currentIndex + 1
  }
  if (key === "ArrowUp") {
    if (currentIndex < 0) return last
    return currentIndex <= 0 ? null : currentIndex - 1
  }
  return null
}

/**
 * A row as this module needs to see it. The sidebar supplies real elements; a
 * test supplies plain objects.
 */
export type CodevalancheSidebarRovingRow = {
  id: string
  isFocused: boolean
  focus: () => void
}

/**
 * Moves focus for one key press and reports which row should now hold the
 * list's single tab stop, or null when the key was not consumed.
 *
 * The tab stop follows focus rather than the selection, so Tab returns a user
 * to the row they were last on and not to the conversation they last opened.
 */
export function moveCodevalancheSidebarRovingFocus(input: {
  key: string
  rows: CodevalancheSidebarRovingRow[]
}): string | null {
  const { key, rows } = input
  const target = resolveCodevalancheSidebarRovingTarget({
    key,
    currentIndex: rows.findIndex((row) => row.isFocused),
    rowCount: rows.length,
  })
  if (target === null) return null
  const row = rows[target]
  if (!row) return null
  row.focus()
  return row.id
}

/**
 * The row that should hold the list's single tab stop, given the row the
 * arrows last landed on and the rows the sidebar is CURRENTLY rendering.
 *
 * WHAT THIS PREVENTS, measured. The roved id is a plain piece of state and
 * nothing in the sidebar's data flow clears it: switch project, collapse a
 * section with "Show less", archive or delete the conversation from its own
 * row menu, or type a search that filters it out, and the row it names stops
 * being rendered. Every remaining row then answers tabIndex -1, and the whole
 * conversation list drops out of the tab sequence - unrecoverable except by
 * Tabbing to some other sidebar control and pressing an arrow. Falling back to
 * null hands the decision to planCodevalancheSidebarTabStops, which is the
 * function that guarantees one stop; this one only answers "is that row still
 * on screen". An earlier version of this comment claimed null on its own was
 * enough because the selected conversation would take the stop - it is not,
 * see the plan's comment for the measured [-1,-1,-1] that claim produced.
 */
export function reconcileCodevalancheSidebarRovingId(input: {
  rovingConversationId: string | null
  renderedRowIds: readonly string[]
}): string | null {
  if (input.rovingConversationId === null) return null
  return input.renderedRowIds.includes(input.rovingConversationId) ? input.rovingConversationId : null
}

/**
 * Which row holds the list's single tab stop, for the rows the sidebar is
 * CURRENTLY rendering.
 *
 * WHAT THIS PREVENTS, measured on the previous cut of this module. The row
 * resolver read a null roved id as "the SELECTED row is the stop", and the
 * sidebar's three call sites all compute `isActive` as
 * `conversation.id === selectedConversationId`. But the selected id is not
 * always one of the rendered rows: press "New task" and the shell hands the
 * sidebar DRAFT_WORKSPACE_CONVERSATION_ID ("draft-new"), and no row is ever
 * rendered with that id. Three rendered rows then answered [-1, -1, -1] -
 * ZERO tab stops, the whole conversation list gone from the tab sequence,
 * which is worse than the one-stop-per-row it replaced. Measured with the
 * exports of this module before the fix:
 *
 *   selected "b",         roving null -> [-1,  0, -1]
 *   selected "draft-new", roving null -> [-1, -1, -1]   <- the defect
 *   selected "draft-new", roving "zz" -> [-1, -1, -1]
 *
 * The answer is to make the decision TOTAL: the roved row if it is still on
 * screen, else the selected row if it is on screen, else the first rendered
 * row. A non-empty list therefore always holds exactly one stop, whatever the
 * selection is.
 */
export type CodevalancheSidebarTabStopPlan = {
  /** The roved row, reconciled against what is on screen. */
  rovingConversationId: string | null
  /**
   * The row that takes the stop when nothing is roved AND no rendered row is
   * active. Null whenever the roved or the selected row can carry it.
   */
  fallbackStopConversationId: string | null
}

export function planCodevalancheSidebarTabStops(input: {
  rovingConversationId: string | null
  selectedConversationId: string | null
  renderedRowIds: readonly string[]
}): CodevalancheSidebarTabStopPlan {
  const rovingConversationId = reconcileCodevalancheSidebarRovingId({
    rovingConversationId: input.rovingConversationId,
    renderedRowIds: input.renderedRowIds,
  })
  if (rovingConversationId !== null) return { rovingConversationId, fallbackStopConversationId: null }
  if (input.selectedConversationId !== null && input.renderedRowIds.includes(input.selectedConversationId)) {
    return { rovingConversationId: null, fallbackStopConversationId: null }
  }
  return { rovingConversationId: null, fallbackStopConversationId: input.renderedRowIds[0] ?? null }
}

/**
 * One row's place in the tab sequence.
 *
 * Exactly one row answers 0: the row the arrows last landed on, or - before
 * the arrows have been used, and again whenever that row stops being rendered
 * - the selected conversation, which is where a user expects Tab to return
 * them, or - when the selection is not a rendered row at all, as it is not
 * while a new task is being drafted - the first row in the list. Every other
 * row answers -1, so the list's cost stops growing with its length.
 *
 * That cost is TWO Tab presses, not one, and this comment used to overstate
 * it: CodevalancheStudioConversationRow.tsx gives this value to both of the
 * row's controls - the conversation link (:202) and the row's options-menu
 * trigger (:307) - so a keyboard user reaches the roved row, then that row's
 * menu, then leaves the list. The third press exits however many
 * conversations are on screen; before the roving tabindex it was two presses
 * per conversation. Collapsing it further to one stop needs the ARIA grid
 * pattern (ArrowRight from the row into the row's controls), which is a
 * follow-up, not this function's job. The behaviour is asserted from rendered
 * pixels in tests/codevalanche-sidebar-tab-stop-mounted.test.mts.
 *
 * `fallbackStopConversationId` comes from planCodevalancheSidebarTabStops,
 * which is the only caller that can see the whole list. Omitting it keeps the
 * old, partial behaviour: no stop at all when nothing is active.
 */
export function resolveCodevalancheSidebarRowTabIndex(input: {
  rowConversationId: string
  rovingConversationId: string | null
  isActive: boolean
  fallbackStopConversationId?: string | null
}): number {
  if (input.rovingConversationId !== null) {
    return input.rovingConversationId === input.rowConversationId ? 0 : -1
  }
  if (input.isActive) return 0
  const fallback = input.fallbackStopConversationId ?? null
  if (fallback !== null) return fallback === input.rowConversationId ? 0 : -1
  return -1
}

/**
 * Whether an arrow press inside the sidebar belongs to the list.
 *
 * A user typing in the sidebar's search box is moving a caret, not walking a
 * list, and a handler that cannot tell the difference eats their arrow keys.
 * Modified presses are left alone too: they belong to the platform (Alt+Arrow
 * reorders elsewhere in this app, and the OS owns the rest).
 */
export function isCodevalancheSidebarRovingKeyEvent(input: {
  key: string
  defaultPrevented: boolean
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  targetTagName: string | null
  targetIsEditable: boolean
}): boolean {
  if (input.defaultPrevented) return false
  if (input.altKey || input.ctrlKey || input.metaKey || input.shiftKey) return false
  if (input.key !== "ArrowDown" && input.key !== "ArrowUp" && input.key !== "Home" && input.key !== "End") return false
  if (input.targetIsEditable) return false
  const tag = (input.targetTagName ?? "").toLowerCase()
  return tag !== "input" && tag !== "textarea" && tag !== "select"
}
