/**
 * THE PANE KINDS, in the right-hand control bar's order (owner decision,
 * 14 Oct 2026: panes as in Claude's desktop app).
 *
 * One entry per kind. Adding a kind is one entry here, one icon in the bar
 * (`CodevalancheStudioPaneBar`) and one content branch
 * (`CodevalancheStudioPaneContent`); a kind whose content does not exist yet
 * is listed with `available: false` so its place, its shortcut number and its
 * badge are reserved, and nothing shows it (no button, no shortcut).
 *
 * Kept free of React and of copy: labels are Studio locale keys, shortcuts are
 * keyboard-registry row ids (never rendered chords: the chord depends on the
 * platform and on what the person rebound).
 */

import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"

export type CodevalancheStudioPaneKind =
  | "files" | "changes" | "browser" | "android" | "terminal" | "chat"
  | "plan" | "tasks" | "artifacts" | "ios" | "worker"

/** What the bar knows when it draws the badges. */
export type CodevalancheStudioPaneBadgeState = {
  /** Files changed in the project's working tree; null when unknown (not a repository, not read yet). */
  readonly changedFileCount: number | null
  /** A terminal tab runs a foreground process. No host reports this today, so it stays false. */
  readonly terminalBusy: boolean
  /** A side chat answered while it was not on screen. */
  readonly sideChatUnread: boolean
  /** For the later kinds: their own numbers, by kind. */
  readonly extra?: Readonly<Partial<Record<CodevalancheStudioPaneKind, CodevalancheStudioPaneBadge | null>>>
}

/**
 * A badge never covers the icon: a count is a small pill at the button's top
 * end, a dot a small circle there. `describedBy` is the locale key that tells
 * a screen reader what the badge means; it joins the button's name.
 */
export type CodevalancheStudioPaneBadge =
  | { readonly type: "count"; readonly value: number; readonly describedBy: CodevalancheStudioLocaleKey }
  | { readonly type: "text"; readonly text: string; readonly describedBy: CodevalancheStudioLocaleKey }
  | { readonly type: "dot"; readonly describedBy: CodevalancheStudioLocaleKey }
  | { readonly type: "spinner"; readonly describedBy: CodevalancheStudioLocaleKey }

export type CodevalancheStudioPaneDefinition = {
  readonly kind: CodevalancheStudioPaneKind
  /** Studio locale key of the pane's name: tooltip, button name, pane header. */
  readonly labelKey: CodevalancheStudioLocaleKey
  /** False until the kind's content exists: no bar button and no shortcut. */
  readonly available: boolean
  /**
   * "conditional": the button shows only while the bar is told the kind is
   * present (`listCodevalancheStudioPaneKinds(present)`), and no shortcut
   * toggles it. Absent: always shown when available.
   */
  readonly presence?: "conditional"
  /** Keyboard row that toggles the kind (Ctrl+1…8 in bar order). */
  readonly toggleShortcutId: string
  /** Keyboard row that only opens the kind, when there is one (the older Ctrl+P / Ctrl+T / Ctrl+Alt+S). */
  readonly openShortcutId: string | null
  readonly badge: (state: CodevalancheStudioPaneBadgeState) => CodevalancheStudioPaneBadge | null
}

const noBadge = () => null
const extraBadge = (kind: CodevalancheStudioPaneKind) => (state: CodevalancheStudioPaneBadgeState) => state.extra?.[kind] ?? null

export const CODEVALANCHE_STUDIO_PANE_REGISTRY: readonly CodevalancheStudioPaneDefinition[] = Object.freeze([
  {
    kind: "files",
    labelKey: "studio.panes.files",
    available: true,
    toggleShortcutId: "panes-toggle-files",
    openShortcutId: "side-panel-files",
    badge: extraBadge("files"),
  },
  {
    kind: "changes",
    labelKey: "studio.panes.changes",
    available: true,
    toggleShortcutId: "panes-toggle-changes",
    openShortcutId: null,
    badge: (state) => state.changedFileCount && state.changedFileCount > 0
      ? { type: "count", value: state.changedFileCount, describedBy: "studio.panes.badge.changedFiles" }
      : null,
  },
  {
    kind: "browser",
    labelKey: "studio.panes.browser",
    available: true,
    toggleShortcutId: "panes-toggle-browser",
    openShortcutId: "side-panel-browser",
    badge: noBadge,
  },
  // Owner, 8 Nov 2026: the Simulator (Android emulator) has a button only
  // while it is relevant: the folder is a native mobile project, or this
  // conversation's device runs or an agent used it (`presence: "conditional"`,
  // read from the Rust status's `mobileProject` / `phase` / `agentSeq`). It
  // has no keyboard row, so no shortcut answers to it. The iPhone preview stays
  // reserved: it answers "unavailable" off a Mac.
  {
    kind: "android",
    labelKey: "studio.android.title",
    available: true,
    presence: "conditional",
    toggleShortcutId: "panes-toggle-android",
    openShortcutId: null,
    badge: noBadge,
  },
  {
    kind: "terminal",
    labelKey: "studio.panes.terminal",
    available: true,
    toggleShortcutId: "panes-toggle-terminal",
    openShortcutId: null,
    badge: (state) => state.terminalBusy ? { type: "dot", describedBy: "studio.panes.badge.terminalBusy" } : null,
  },
  {
    kind: "chat",
    labelKey: "studio.panes.sideChat",
    available: true,
    toggleShortcutId: "panes-toggle-chat",
    openShortcutId: "side-panel-chat",
    badge: (state) => state.sideChatUnread ? { type: "dot", describedBy: "studio.panes.badge.sideChatUnread" } : null,
  },
  // Reserved for the lane that builds them: Plan ("3/7"), Background tasks
  // (spinner or count) and Artifacts (count) read their badge from `extra`.
  { kind: "plan", labelKey: "studio.panes.plan", available: false, toggleShortcutId: "panes-toggle-plan", openShortcutId: null, badge: extraBadge("plan") },
  { kind: "tasks", labelKey: "studio.panes.backgroundTasks", available: false, toggleShortcutId: "panes-toggle-tasks", openShortcutId: null, badge: extraBadge("tasks") },
  { kind: "artifacts", labelKey: "studio.panes.artifacts", available: true, toggleShortcutId: "panes-toggle-artifacts", openShortcutId: null, badge: extraBadge("artifacts") },
  { kind: "ios", labelKey: "studio.ios.title", available: false, toggleShortcutId: "panes-toggle-ios", openShortcutId: null, badge: noBadge },
  // The project panel (Threads, Results, Context) and the thread opened from it: only beside a Coordinator.
  { kind: "worker", labelKey: "studio.coordinator.team.panel", available: true, presence: "conditional", toggleShortcutId: "", openShortcutId: null, badge: noBadge },
] satisfies readonly CodevalancheStudioPaneDefinition[])

/** Whether the bar draws this entry: available, and present when it is conditional. */
export function isCodevalancheStudioPaneShown(entry: CodevalancheStudioPaneDefinition, present: readonly CodevalancheStudioPaneKind[] = []): boolean {
  return entry.available && (entry.presence !== "conditional" || present.includes(entry.kind))
}

/** The kinds the bar shows, in its order; `present` names the conditional kinds that are relevant now. */
export function listCodevalancheStudioPaneKinds(present: readonly CodevalancheStudioPaneKind[] = []): CodevalancheStudioPaneKind[] {
  return CODEVALANCHE_STUDIO_PANE_REGISTRY.filter((entry) => isCodevalancheStudioPaneShown(entry, present)).map((entry) => entry.kind)
}

export function getCodevalancheStudioPaneDefinition(kind: CodevalancheStudioPaneKind): CodevalancheStudioPaneDefinition {
  return CODEVALANCHE_STUDIO_PANE_REGISTRY.find((entry) => entry.kind === kind)!
}

/** Ctrl+\: closes every pane. */
export const CODEVALANCHE_STUDIO_PANES_CLOSE_ALL_SHORTCUT_ID = "panes-close-all"

export type CodevalancheStudioPaneShortcutAction =
  | { readonly type: "toggle"; readonly kind: CodevalancheStudioPaneKind }
  | { readonly type: "open"; readonly kind: CodevalancheStudioPaneKind }
  | { readonly type: "close-all" }

/**
 * Maps a matched keyboard COMMAND to what it does to the panes, or null.
 *
 * No key is read here: which keys reach a command is the person's decision,
 * taken by `matchCodevalancheKeyboardCommand` against the registry plus their
 * keymap. A kind that is not available yet answers to nothing.
 */
export function resolveCodevalancheStudioPaneShortcut(commandId: string): CodevalancheStudioPaneShortcutAction | null {
  if (commandId === CODEVALANCHE_STUDIO_PANES_CLOSE_ALL_SHORTCUT_ID) return { type: "close-all" }
  for (const entry of CODEVALANCHE_STUDIO_PANE_REGISTRY) {
    if (!entry.available || entry.presence) continue
    if (entry.toggleShortcutId === commandId) return { type: "toggle", kind: entry.kind }
    if (entry.openShortcutId === commandId) return { type: "open", kind: entry.kind }
  }
  return null
}
