/**
 * The "Desktop app" shortcut rows, answered from the keyboard where the shell
 * builds no native menu.
 *
 * WHAT WAS WRONG (settings audit R2, finding 1, 2026-09-25). The twenty
 * `desktop-menu` rows -- New chat, Settings, Toggle the project sidebar, the
 * terminal, zoom, full screen and the rest -- were only ever
 * native menu accelerators. Since `91fcfafad` (2026-08-30) the shell builds
 * that menu on macOS alone (`desktop/src-tauri/src/lib.rs`), and the Studio
 * matcher skipped every `desktop-menu` row, so on Windows none of them did
 * anything while the title bar, the command palette and Settings went on
 * printing their keys, and a rebind showed "Changed" and changed nothing.
 *
 * WHAT THIS IS. The table below maps each row to exactly what the native menu
 * item carrying that row does (`desktop/src-tauri/src/menu/mod.rs`): either a
 * Studio action string -- the one `MenuAction::Renderer` emits and
 * `handleCodevalancheDesktopMenuAction` already handles -- or a shell action,
 * which the renderer asks the shell to run through
 * `windowControls.runMenuShellAction` (`menu_run_shell_action`), the same
 * `menu::dispatch` the native item reaches. One table, pinned against the
 * template from both sides, so the keyboard and the menu cannot drift apart.
 *
 * WHICH KEYS A FOCUSED SURFACE KEEPS. A native accelerator fires whatever has
 * focus; a renderer door must not be that blunt:
 *  - a key a focused surface already handled (`defaultPrevented`) is left to
 *    it -- the shortcut recorder, the code editor's save, any widget's own key;
 *  - in a text field the editing keys (undo, redo, cut, copy, paste, select
 *    all, word and line movement; bold/italic/underline in rich text) stay
 *    with the field even when the person has bound a menu row to one of them;
 *  - in a terminal every key the terminal turns into input for the shell
 *    (Ctrl+letter, Ctrl+[ \ ], Alt+key, function and navigation keys) stays
 *    with the shell -- Ctrl+R is reverse search there, not a page reload;
 *  - the Browser panel's page is a separate native webview (or an iframe), so
 *    its keys, and the annotate overlay inside it, never reach this document.
 *
 * Pure and dependency-free apart from the keymap, like the registry: the hook,
 * the palette and the tests read the same rules.
 */

import {
  CODEVALANCHE_KEYBOARD_SHORTCUTS,
  formatCodevalancheKeyboardEffectiveChordId,
  type CodevalancheKeyboardChord,
  type CodevalancheKeyboardModifier,
  type CodevalancheKeyboardPlatform,
  type CodevalancheKeyboardShortcutRow,
} from "./keyboard-shortcuts.ts"
import {
  matchCodevalancheKeyboardCommand,
  readCodevalancheKeyboardPressedChord,
  type CodevalancheKeyboardContext,
  type CodevalancheKeyboardKeymap,
  type CodevalancheKeyboardMatchEvent,
} from "./keyboard-keymap.ts"

export type CodevalancheDesktopMenuKeyRoute =
  | { readonly kind: "studio"; readonly rowId: string; readonly action: string }
  | { readonly kind: "shell"; readonly rowId: string; readonly menuId: string }

type RouteTarget =
  | { readonly kind: "studio"; readonly action: string }
  | { readonly kind: "shell"; readonly menuId: string }

function studioRoute(action: string): RouteTarget {
  return Object.freeze({ kind: "studio" as const, action })
}

function shellRoute(menuId: string): RouteTarget {
  return Object.freeze({ kind: "shell" as const, menuId })
}

/**
 * Row id -> what the native menu item with that `row_id` does. Every
 * `desktop-menu` row of the registry is here, and nothing else is.
 */
export const CODEVALANCHE_DESKTOP_MENU_KEY_ROUTES: Readonly<Record<string, RouteTarget>> = Object.freeze({
  "menu-new-window": shellRoute("menu-new-window"),
  "menu-new-chat": studioRoute("new-chat"),
  "menu-open-folder": studioRoute("open-folder"),
  "menu-settings": studioRoute("settings"),
  "menu-toggle-sidebar": studioRoute("toggle-sidebar"),
  "menu-toggle-terminal": studioRoute("toggle-terminal"),
  "menu-open-terminal": studioRoute("open-terminal"),
  "menu-toggle-file-tree": studioRoute("toggle-file-tree"),
  "menu-reload-browser-page": studioRoute("reload-browser-page"),
  "menu-toggle-side-panel": studioRoute("toggle-side-panel"),
  "menu-find": studioRoute("find"),
  "menu-previous-chat": studioRoute("previous-chat"),
  "menu-next-chat": studioRoute("next-chat"),
  "menu-back": studioRoute("back"),
  "menu-forward": studioRoute("forward"),
  "menu-zoom-in": shellRoute("menu-zoom-in"),
  "menu-zoom-out": shellRoute("menu-zoom-out"),
  "menu-actual-size": shellRoute("menu-actual-size"),
  "menu-full-screen": shellRoute("menu-full-screen"),
  "menu-devtools": shellRoute("menu-devtools"),
})

// ---------------------------------------------------------------------------
// Who answers the desktop-menu rows on this machine
// ---------------------------------------------------------------------------

/**
 * `native-menu`: the shell built a native menu, whose accelerators answer the
 * rows (macOS) -- the renderer must stay out, or every chord would run twice.
 * `renderer`: a desktop shell with no native menu (Windows, and Linux, which
 * follows Windows in `lib.rs`) -- the renderer door answers them.
 * `none`: a plain browser tab. The rows are desktop rows; there is no window
 * to zoom and no menu to mirror, and Ctrl+N or Ctrl+R belong to the browser.
 */
export type CodevalancheDesktopMenuKeyRouting = "native-menu" | "renderer" | "none"

export function resolveCodevalancheDesktopMenuKeyRouting(input: {
  readonly desktopEnabled: boolean
  readonly desktopPlatform?: "windows" | "macos" | "linux" | null
  readonly keyboardPlatform: CodevalancheKeyboardPlatform
}): CodevalancheDesktopMenuKeyRouting {
  if (!input.desktopEnabled) return "none"
  if (input.desktopPlatform === "macos") return "native-menu"
  // A shell that did not say which OS it is: trust the keyboard's answer,
  // because the only shell that builds a menu is the macOS one.
  if (!input.desktopPlatform && input.keyboardPlatform === "mac") return "native-menu"
  return "renderer"
}

/**
 * The registry as a surface should print it on this machine.
 *
 * Every inline hint (the command palette above all) formats from these rows. In
 * a browser tab no desktop-menu row can run, so its chord is not printed; a
 * hint for a key that does nothing is the stale-list defect the registry exists
 * to prevent.
 */
export function applyCodevalancheDesktopMenuKeyRouting(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  routing: CodevalancheDesktopMenuKeyRouting,
): readonly CodevalancheKeyboardShortcutRow[] {
  if (routing !== "none") return rows
  return rows.map((row) => (row.surface === "desktop-menu" ? { ...row, chords: [] } : row))
}

// ---------------------------------------------------------------------------
// Which keys a focused surface keeps
// ---------------------------------------------------------------------------

/** What kind of field, if any, a keypress was typed into. */
export type CodevalancheKeyboardTargetKind = "none" | "text" | "rich-text"

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
])

/**
 * Read the event target's field kind without touching DOM types, so the rule
 * is testable with plain objects.
 */
export function classifyCodevalancheKeyboardTarget(target: unknown): CodevalancheKeyboardTargetKind {
  if (!target || typeof target !== "object") return "none"
  const element = target as { tagName?: unknown; type?: unknown; isContentEditable?: unknown }
  if (element.isContentEditable === true) return "rich-text"
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : ""
  if (tag === "TEXTAREA") return "text"
  if (tag !== "INPUT") return "none"
  const type = typeof element.type === "string" ? element.type.toLowerCase() : "text"
  return NON_TEXT_INPUT_TYPES.has(type) ? "none" : "text"
}

type EditingChord = { readonly key: string; readonly modifiers: readonly CodevalancheKeyboardModifier[] }

function editing(key: string, ...modifiers: readonly CodevalancheKeyboardModifier[]): EditingChord {
  return { key, modifiers }
}

const CARET_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"] as const

/**
 * The editing chords a text field answers, in the registry's `mod`
 * vocabulary. A rebind cannot take one of these away from a field: the person
 * who bound New chat to Ctrl+Z still gets undo while typing, and New chat
 * everywhere else.
 */
const TEXT_EDITING_CHORDS: readonly EditingChord[] = [
  editing("Z", "mod"),
  editing("Z", "mod", "shift"),
  editing("Y", "mod"),
  editing("X", "mod"),
  editing("C", "mod"),
  editing("V", "mod"),
  editing("V", "mod", "shift"),
  editing("A", "mod"),
  editing("Insert", "mod"),
  editing("Insert", "shift"),
  editing("Delete", "shift"),
  editing("Backspace", "mod"),
  editing("Delete", "mod"),
  editing("Backspace", "alt"),
  ...CARET_KEYS.flatMap((key) => [
    editing(key, "mod"),
    editing(key, "mod", "shift"),
    editing(key, "alt"),
    editing(key, "alt", "shift"),
  ]),
]

/** Formatting a rich-text field applies on its own (Chromium's editing keys). */
const RICH_TEXT_EDITING_CHORDS: readonly EditingChord[] = [
  editing("B", "mod"),
  editing("I", "mod"),
  editing("U", "mod"),
]

const editingChordIdCache = new Map<string, ReadonlySet<string>>()

function editingChordIds(
  name: "text" | "rich-text",
  platform: CodevalancheKeyboardPlatform,
): ReadonlySet<string> {
  const cacheKey = `${name}:${platform}`
  const cached = editingChordIdCache.get(cacheKey)
  if (cached) return cached
  const chords = name === "text" ? TEXT_EDITING_CHORDS : RICH_TEXT_EDITING_CHORDS
  const ids = new Set(chords.map((chord) => formatCodevalancheKeyboardEffectiveChordId(chord, platform)))
  editingChordIdCache.set(cacheKey, ids)
  return ids
}

/** True when a field of `target` kind answers this keypress itself. */
export function isCodevalancheTextEditingKeypress(
  event: CodevalancheKeyboardMatchEvent,
  platform: CodevalancheKeyboardPlatform,
  target: CodevalancheKeyboardTargetKind,
): boolean {
  if (target === "none") return false
  const chord = readCodevalancheKeyboardPressedChord(event, platform)
  if (!chord) return false
  const pressed = formatCodevalancheKeyboardEffectiveChordId(chord, platform)
  if (editingChordIds("text", platform).has(pressed)) return true
  return target === "rich-text" && editingChordIds("rich-text", platform).has(pressed)
}

const TERMINAL_NAVIGATION_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Insert",
  "Delete",
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
])

const TERMINAL_FUNCTION_KEY = /^F([1-9]|1[0-2])$/

/**
 * True when a terminal turns this keypress into input for the shell.
 *
 * The rule is xterm.js's own (`evaluateKeyboardEvent`, @xterm/xterm 5.5):
 * Ctrl+letter, Ctrl+Space, Ctrl+3..8 and Ctrl+[ \ ] become control
 * characters; Ctrl+Shift+- and Ctrl+Shift+2 become ^_ and NUL; Alt+key is sent
 * with an Escape in front; F1-F12 and the navigation keys are sequences. What
 * the terminal does NOT send -- Ctrl+Shift+letter, Ctrl+, Ctrl+- Ctrl+0
 * Ctrl+= Ctrl+` and, on Windows, Ctrl+Alt (which xterm leaves to the keyboard
 * layout as AltGr) -- is free for the menu rows, so Ctrl+` still reaches the
 * terminal command from inside the terminal.
 *
 * xterm also stops the propagation of every key it sends, so this is the
 * written-down half of a rule the terminal enforces anyway; it keeps holding if
 * a terminal surface is ever built on something that does not.
 */
export function isCodevalancheTerminalKeypress(
  event: CodevalancheKeyboardMatchEvent,
  options: { readonly ctrlAltIsAltGraph: boolean },
): boolean {
  const key = event.key
  const code = typeof event.code === "string" ? event.code : ""
  if (TERMINAL_FUNCTION_KEY.test(key)) return true
  if (TERMINAL_NAVIGATION_KEYS.has(key)) return true
  if (event.metaKey === true) return false
  const ctrl = event.ctrlKey === true
  const alt = event.altKey === true
  const shift = event.shiftKey === true
  if (ctrl && !alt && !shift) {
    if (/^Key[A-Z]$/.test(code) || /^[a-z]$/i.test(key)) return true
    if (code === "Space" || key === " ") return true
    if (/^Digit[3-8]$/.test(code)) return true
    return ["BracketLeft", "Backslash", "BracketRight"].includes(code) || ["[", "\\", "]"].includes(key)
  }
  if (ctrl && shift && !alt) return key === "_" || key === "@"
  if (alt && !ctrl) return key.length === 1 || key === " "
  if (alt && ctrl) return !options.ctrlAltIsAltGraph
  return false
}

/** Validate terminal-only bindings against the same focus rules as keydown. */
export function terminalOwnsShortcut(
  chord: CodevalancheKeyboardChord,
  platform: CodevalancheKeyboardPlatform,
  ctrlAltIsAltGraph: boolean,
): boolean {
  const { key, modifiers } = chord
  const event = {
    key: key === "Space" ? " " : key,
    code: /^\d$/.test(key) ? `Digit${key}` : key,
    ctrlKey: modifiers.includes("ctrl") || (platform !== "mac" && modifiers.includes("mod")),
    metaKey: platform === "mac" && modifiers.includes("mod"),
    altKey: modifiers.includes("alt"),
    shiftKey: modifiers.includes("shift"),
  }
  return isCodevalancheTerminalKeypress(event, { ctrlAltIsAltGraph })
    || isCodevalancheTextEditingKeypress(event, platform, "text")
}

// ---------------------------------------------------------------------------
// The door's decision
// ---------------------------------------------------------------------------

export type CodevalancheDesktopMenuKeyEvent = CodevalancheKeyboardMatchEvent & {
  readonly defaultPrevented?: boolean
}

/**
 * The menu row a keypress runs, and how, or null when it runs none here.
 *
 * The chord is decided by the ONE matcher, from the registry plus the person's
 * keymap -- rebinds, removals and conditions included -- asked for the
 * `desktop-menu` rows only. Everything after the match is the focus rules
 * above and one availability check: a shell action is claimed only when the
 * shell offers the door to run it, so an older shell leaves the key alone
 * instead of swallowing it.
 */
export function resolveCodevalancheDesktopMenuKeyRoute(input: {
  readonly event: CodevalancheDesktopMenuKeyEvent
  readonly keymap: CodevalancheKeyboardKeymap
  readonly platform: CodevalancheKeyboardPlatform
  readonly context: CodevalancheKeyboardContext
  readonly routing: CodevalancheDesktopMenuKeyRouting
  readonly target: CodevalancheKeyboardTargetKind
  readonly shellActionsAvailable: boolean
  readonly ctrlAltIsAltGraph?: boolean
  readonly rows?: readonly CodevalancheKeyboardShortcutRow[]
}): CodevalancheDesktopMenuKeyRoute | null {
  if (input.routing !== "renderer") return null
  if (input.event.defaultPrevented === true) return null
  const rowId = matchCodevalancheKeyboardCommand(
    input.rows ?? CODEVALANCHE_KEYBOARD_SHORTCUTS,
    input.keymap,
    input.event,
    input.platform,
    input.context,
    { rebindKinds: ["desktop-menu"], textInputTarget: input.target === "text" || input.target === "rich-text" },
  )
  if (!rowId) return null
  const route = CODEVALANCHE_DESKTOP_MENU_KEY_ROUTES[rowId]
  if (!route) return null
  if (
    input.context.terminalFocus
    && isCodevalancheTerminalKeypress(input.event, { ctrlAltIsAltGraph: input.ctrlAltIsAltGraph !== false })
  ) {
    return null
  }
  if (isCodevalancheTextEditingKeypress(input.event, input.platform, input.target)) return null
  if (route.kind === "shell") {
    return input.shellActionsAvailable ? { kind: "shell", rowId, menuId: route.menuId } : null
  }
  return { kind: "studio", rowId, action: route.action }
}

// ---------------------------------------------------------------------------
// Lot F — F3 (D-2): rows that only open developer tools
// ---------------------------------------------------------------------------

/**
 * DEVELOPER TOOLS EXIST ONLY IN A DEBUG BUILD (owner decision D-2, 25 Sep 2026).
 *
 * A release build of the shell carries no developer tools: its `tauri`
 * dependency has no `devtools` feature, so the webview has none to open, and
 * the shell's "Toggle DevTools" action is compiled only into a debug build
 * (`desktop/src-tauri/src/menu/mod.rs`). The shell states which build it is
 * through the bridge's `capabilities.developerTools`
 * (`desktop/src-tauri/src/desktop-host-bridge.js`, substituted in `lib.rs`).
 *
 * Under the "no dead controls" rule, nothing that only opens them is offered
 * where there are none: the Settings ▸ Keyboard shortcuts row, and the door
 * above, which would otherwise swallow Ctrl+Shift+I for nothing. Nothing is
 * deleted — the registry row, its words and the shell action stay, and a debug
 * build shows all of them.
 */
export const CODEVALANCHE_DEVELOPER_TOOLS_SHORTCUT_ROW_IDS: readonly string[] = Object.freeze([
  "menu-devtools",
])

/** True only when the desktop shell says, in so many words, that this build has developer tools. */
export function readCodevalancheDesktopDeveloperToolsAvailable(globalLike: unknown = globalThis): boolean {
  const desktop = (globalLike as {
    readonly codevalancheDesktop?: { readonly capabilities?: { readonly developerTools?: unknown } | null } | null
  } | null | undefined)?.codevalancheDesktop
  return desktop?.capabilities?.developerTools === true
}

/** The rows a surface may offer on this build: all of them, minus developer tools where there are none. */
export function listCodevalancheKeyboardShortcutsForDeveloperTools<Row extends { readonly id: string }>(
  rows: readonly Row[],
  developerToolsAvailable: boolean,
): readonly Row[] {
  if (developerToolsAvailable) return rows
  return rows.filter((row) => !CODEVALANCHE_DEVELOPER_TOOLS_SHORTCUT_ROW_IDS.includes(row.id))
}
