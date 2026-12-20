import type { CodevalancheStudioDesktopMenuAction } from "./CodevalancheStudioDesktopTitleBar"

/**
 * The one menu of the new bar, laid out as Figma's (Maintainer, 2 Nov 2026): plain
 * rows in groups, and a submenu only for what would crowd them. The actions are
 * the ones of the File / Edit / View / Window / Help table, which stays as the
 * old bar's row and the native menu's parity record; a test holds the two equal.
 */
export type CodevalancheStudioDesktopMenuLayoutRow =
  | { kind: "action"; action: CodevalancheStudioDesktopMenuAction }
  | { kind: "tab"; tab: "close" | "reopen" }
  | { kind: "recentlyClosed" }
  | { kind: "submenu"; submenu: "view" | "navigate" | "help" }

const action = (name: CodevalancheStudioDesktopMenuAction): CodevalancheStudioDesktopMenuLayoutRow => ({ kind: "action", action: name })

export const CODEVALANCHE_STUDIO_DESKTOP_MENU_LAYOUT: readonly (readonly CodevalancheStudioDesktopMenuLayoutRow[])[] = [
  [action("new-chat"), action("open-folder")],
  [{ kind: "tab", tab: "close" }, { kind: "tab", tab: "reopen" }, { kind: "recentlyClosed" }],
  [action("find"), { kind: "submenu", submenu: "view" }, { kind: "submenu", submenu: "navigate" }],
  [action("settings"), { kind: "submenu", submenu: "help" }],
  [action("about"), action("check-for-updates")],
  [action("exit")],
]

/** The tab chords live in the tab bar's own keydown, not in the rebindable registry. */
export const CODEVALANCHE_STUDIO_PROJECT_TAB_CHORDS = { close: "Ctrl+W", reopen: "Ctrl+Shift+T", list: "Ctrl+Shift+Y" } as const

export const CODEVALANCHE_STUDIO_DESKTOP_MENU_SUBMENUS: Readonly<Record<"view" | "navigate" | "help", readonly (readonly CodevalancheStudioDesktopMenuAction[])[]>> = {
  view: [["toggle-sidebar", "toggle-terminal", "toggle-side-panel"], ["open-browser-tab", "open-terminal"]],
  navigate: [["back", "forward"], ["previous-chat", "next-chat"]],
  help: [["shortcuts", "provide-feedback"]],
}

/**
 * Rows the table above still lists (it is the native menu's parity record) but
 * no menu shows. "Restart Sidecar" restarted the Node background service; the
 * app no longer runs one (no Node at runtime since 4 Nov 2026), so the row could
 * only ever answer "stopped". Maintainer, 8 Nov 2026: keep Back and Forward, hide
 * this row. Both bars read this set, so the row cannot come back in one of them.
 */
export const CODEVALANCHE_STUDIO_DESKTOP_MENU_RETIRED_ACTIONS: ReadonlySet<CodevalancheStudioDesktopMenuAction> = new Set<CodevalancheStudioDesktopMenuAction>(["restart-sidecar"])
