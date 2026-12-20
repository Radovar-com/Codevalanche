/**
 * The words of the panes beside the conversation (owner, 14 Oct 2026): the
 * pane bar at the window's inline end, each pane's header (its tabs, maximize
 * and close) and the dividers between them.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` rather than inside it, like the
 * subscription rings' words: it is spread into that list as one contiguous
 * block, and its placeholders are declared through it, like every other Studio
 * key.
 */
export const CODEVALANCHE_STUDIO_PANES_LOCALE_KEYS = [
  "studio.panes.bar",
  "studio.panes.files",
  "studio.panes.changes",
  "studio.panes.browser",
  "studio.panes.terminal",
  "studio.panes.sideChat",
  "studio.panes.plan",
  "studio.panes.backgroundTasks",
  "studio.panes.artifacts",
  "studio.panes.tooltipWithShortcut",
  "studio.panes.buttonWithBadge",
  "studio.panes.badge.changedFiles",
  "studio.panes.badge.terminalBusy",
  "studio.panes.badge.sideChatUnread",
  "studio.panes.maximize",
  "studio.panes.restore",
  "studio.panes.closePane",
  "studio.panes.resize",
  "studio.panes.files.tabs",
  "studio.panes.sideChat.tabs",
  "studio.panes.sideChat.newTab",
  "studio.panes.sideChat.tabLabel",
  "studio.panes.sideChat.btwTitle",
  "studio.panes.sideChat.copyNote",
  "studio.panes.sideChat.copyNoteUpTo",
  "studio.panes.sideChat.readMain",
  "studio.panes.sideChat.sendToMain",
  "studio.panes.sideChat.mainUpdateIntro",
  "studio.panes.sideChat.mainUpdateNone",
  "studio.panes.sideChat.fromSideChat",
  "studio.panes.sideChat.nothingToSend",
  "studio.panes.sideChat.speakerYou",
  "studio.panes.sideChat.speakerAgent",
] as const

/** The placeholders each of these messages carries, exactly. */
export const CODEVALANCHE_STUDIO_PANES_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.panes.tooltipWithShortcut": ["name", "shortcut"],
  "studio.panes.buttonWithBadge": ["name", "badge"],
  "studio.panes.badge.changedFiles": ["count"],
  "studio.panes.closePane": ["name"],
  "studio.panes.sideChat.tabLabel": ["number"],
  "studio.panes.sideChat.btwTitle": ["title"],
  "studio.panes.sideChat.copyNote": ["title"],
  "studio.panes.sideChat.copyNoteUpTo": ["title", "time"],
  "studio.panes.sideChat.mainUpdateIntro": ["title"],
  "studio.panes.sideChat.fromSideChat": ["title"],
}

/** Messages authored per plural category in every bundle. */
export const CODEVALANCHE_STUDIO_PANES_PLURAL_KEYS: ReadonlySet<string> = new Set(["studio.panes.badge.changedFiles"])
