import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"
import { resolveCodevalancheStudioPaneShortcut } from "./codevalancheStudioPaneRegistry.ts"

type Panes = Pick<CodevalancheStudioPanesController, "open" | "toggle" | "toggleAll" | "anyOpen" | "openKinds">
type PaneKind = Parameters<Panes["open"]>[0]

const PANE_ACTIONS: Readonly<Record<string, { kind: PaneKind | null; toggle: boolean }>> = {
  "toggle-terminal": { kind: "terminal", toggle: true },
  "open-terminal": { kind: "terminal", toggle: false },
  "toggle-file-tree": { kind: "files", toggle: true },
  "open-browser-tab": { kind: "browser", toggle: false },
  "toggle-side-panel": { kind: null, toggle: true },
}

/**
 * The menu, palette and shortcut commands that show a pane (Neon P1, 24 Nov 2026). While a home board covers the
 * conversation, the pane would open (or a toggle would close it) unseen under the board: the board closes first, and
 * a toggle of a pane that is already open only reveals it. Returns false for any other action.
 */
export function runCodevalancheStudioPaneMenuAction(action: string, panes: Panes, boardCovers: boolean, closeBoard: () => void): boolean {
  const entry = PANE_ACTIONS[action]
  if (!entry) return false
  const alreadyShown = entry.kind ? panes.openKinds.includes(entry.kind) : panes.anyOpen
  if (boardCovers) {
    closeBoard()
    if (entry.toggle && alreadyShown) return true
  }
  if (!entry.kind) panes.toggleAll()
  else if (entry.toggle) panes.toggle(entry.kind)
  else panes.open(entry.kind)
  return true
}

const NEED_A_CONVERSATION = ["new-chat", "previous-chat", "next-chat", "toggle-file-tree", "open-browser-tab", "open-terminal", "toggle-side-panel", "toggle-terminal"]
const NEED_THE_SIDEBAR = ["find", "toggle-sidebar"]
/**
 * Ctrl+K on the start screen (Neon P3, 24 Nov 2026): no project is open, so the commands that act on a conversation
 * or its panes are left out; Find and Toggle sidebar stay while the start screen shows its sidebar.
 */
export function resolveCodevalancheStudioStartScreenPaletteHiddenActions(hasSidebar: boolean): ReadonlySet<string> {
  return new Set(hasSidebar ? NEED_A_CONVERSATION : [...NEED_A_CONVERSATION, ...NEED_THE_SIDEBAR])
}

/**
 * The pane shortcuts (Ctrl+J, Ctrl+`, ...) go to the panes directly, not through the menu. Over a home board they
 * close the board first too; a toggle of a pane already open only reveals it. Returns true when the board took the
 * shortcut; false lets the panes run it as usual (close-all is left to them: it shows nothing).
 */
export function revealCodevalancheStudioPaneShortcutOverBoard(command: string, panes: Pick<Panes, "openKinds">, boardCovers: boolean, closeBoard: () => void): boolean {
  const action = resolveCodevalancheStudioPaneShortcut(command)
  if (!boardCovers || !action || action.type === "close-all") return false
  closeBoard()
  return action.type === "toggle" && panes.openKinds.includes(action.kind)
}
