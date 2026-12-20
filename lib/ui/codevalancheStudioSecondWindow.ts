/**
 * CAN THE STUDIO OPEN A SECOND WINDOW? NOT YET (Q86, lot D · D2, 25 Sep 2026).
 *
 * WHAT THE PERSON MET. The conversation's "…" menu (and its right-click menu)
 * offered "Open in new window", which calls `window.open` on the conversation
 * link; inside the desktop shell that opens nothing, and the app stayed one
 * window (checked on the installed 0.2.7820: one "Tauri Window"). Settings ▸
 * Keyboard Shortcuts listed "New window — Open a second Codevalanche window"
 * on Ctrl+Shift+N, whose shell action only focuses the window that is already
 * there (`ShellAction::NewWindow`; lane B2's README, gap 1): a second Studio
 * window would not hold the `main-studio` label authority.
 *
 * THE DECISION (integrator, under the owner's "no dead controls" rule): a
 * control that promises a second window is not shown until a real one exists.
 * Nothing is deleted: the menu handler, the shell action and the registry row
 * stay, so turning this flag on (once the shell can host a second Studio
 * window) brings every surface back at once.
 *
 * The chord itself is unchanged: Ctrl+Shift+N still reaches the shell action
 * it always reached, which focuses this window. Only what ADVERTISES a second
 * window is withheld here.
 */
export const CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE: boolean = false

/** Registry rows (lib/ui/keyboard-shortcuts.ts) whose whole promise is a second window. */
const CODEVALANCHE_STUDIO_SECOND_WINDOW_SHORTCUT_ROW_IDS: readonly string[] = Object.freeze([
  "menu-new-window",
])

/** Whether a keyboard-shortcut row may be listed to the person on this build. */
export function isCodevalancheKeyboardShortcutRowOffered(
  rowId: string,
  secondWindowAvailable: boolean = CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE,
): boolean {
  return secondWindowAvailable || !CODEVALANCHE_STUDIO_SECOND_WINDOW_SHORTCUT_ROW_IDS.includes(rowId)
}

/** The rows a shortcut list may show: every row but the ones withheld above. */
export function listCodevalancheOfferedKeyboardShortcuts<Row extends { readonly id: string }>(
  rows: readonly Row[],
  secondWindowAvailable: boolean = CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE,
): readonly Row[] {
  return rows.filter((row) => isCodevalancheKeyboardShortcutRowOffered(row.id, secondWindowAvailable))
}
