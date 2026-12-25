/**
 * The keyboard-shortcut registry for Codevalanche Studio and the packaged desktop
 * application menu.
 *
 * WHAT DEFECT THIS PREVENTS. A shortcuts screen is normally a hand-written
 * list, and a hand-written list rots the first time someone edits a handler:
 * the app stops doing what the screen promises, and the screen keeps teaching
 * the user a chord that does nothing. That is worse than having no screen. So
 * every row here carries `provenance` -- the file of the handler that actually
 * implements the binding, a literal from the line that decides it and, where
 * that literal alone could name more than one place, an anchor beside it -- and
 * `tests/components/codevalanche-keyboard-shortcuts.test.mts` reads those files and
 * fails when the binding named by a row is no longer there. No row stores a
 * line number: an edit above a handler moves nothing the test reads.
 *
 * SCOPE. The registry lists bindings reachable from Codevalanche Studio (`/studio`)
 * and from the packaged desktop application menu. It deliberately omits:
 *  - native form and ARIA defaults Codevalanche merely re-implements (Enter to
 *    commit a single-line rename field, Enter/Space to activate a chip);
 *  - bindings outside Studio (the `/` app-shell sidebar Escape in
 *    `app/_components/GlobalSidebar.tsx:124`);
 *  - universal OS clipboard and window-lifecycle roles in the Electron menu
 *    (Undo, Redo, Cut, Copy, Paste, Select All, Close, Exit, Minimize).
 * Those are real key handlers; they are not shortcuts a user needs taught.
 *
 * WHAT IS REBINDABLE, AND WHY NOT EVERYTHING. Every row declares `rebind`, and
 * that field is a claim about the handler, not a UI preference:
 *  - `studio` rows are matched through `matchCodevalancheKeyboardCommand` in
 *    `lib/ui/keyboard-keymap.ts`, so a user override actually decides them;
 *  - `desktop-menu` rows go through the accelerator resolver in
 *    `desktop/src-tauri/src/menu/mod.rs` (`resolve_menu_accelerator`), which
 *    the shell rebuilds from the saved keymap, where a native menu is built
 *    (macOS); where none is (Windows), the same matcher answers them through
 *    the renderer door in `lib/ui/keyboard-desktop-menu.ts`, which runs the
 *    action the native menu item would have run;
 *  - `fixed` rows carry the reason they cannot move, and the panel offers no
 *    Edit control for them.
 * A row marked rebindable whose handler does not consult the keymap is the one
 * defect that makes a rebinding screen a lie, and the keymap suite pins exactly
 * that: it opens the handler files and fails when one stops calling the matcher.
 *
 * Pure and dependency-free on purpose: the test suite, the panel, the keymap
 * and the handlers all read the same rows without pulling in React.
 */

import { CODEVALANCHE_KEYBOARD_SHORTCUTS } from "./keyboard-shortcut-catalog.ts"

export { CODEVALANCHE_KEYBOARD_SHORTCUTS }

export type CodevalancheKeyboardPlatform = "mac" | "other"

/**
 * `mod` is the command modifier a Studio handler accepts as
 * `event.ctrlKey || event.metaKey`, so it is Command on macOS and Control
 * elsewhere. Electron's `CmdOrCtrl` accelerators use that same `mod` meaning.
 * `ctrl` remains available for a binding that explicitly requires the Control
 * key on every platform; it must never be used to model `CmdOrCtrl`.
 */
export type CodevalancheKeyboardModifier = "mod" | "ctrl" | "alt" | "shift"

/** Where a binding is live. `desktop-menu` rows do not exist in a browser tab. */
type CodevalancheKeyboardShortcutSurface = "studio" | "desktop-menu"

/**
 * How far a binding reaches, taken from the shape of its handler.
 *
 * `global` handlers sit on a window/document keydown listener, or are Electron
 * menu accelerators: they fire whatever has focus. `scoped` handlers are
 * element `onKeyDown` props: they fire only while that one surface is focused.
 *
 * WHAT DEFECT THIS PREVENTS. Without the distinction, conflict detection is
 * useless noise -- Enter sends the prompt or runs the highlighted palette
 * command, and those do not contend because only one surface can have focus.
 * Two `global` rows on one chord genuinely do
 * contend, and that is the case worth surfacing.
 */
type CodevalancheKeyboardShortcutReach = "global" | "scoped"

export type CodevalancheKeyboardChord = {
  readonly modifiers: readonly CodevalancheKeyboardModifier[]
  /** Canonical key token. Rendered through the platform mapping, never verbatim. */
  readonly key: string
}

export type CodevalancheKeyboardShortcutProvenance = {
  /** Repo-relative path of the handler that implements the binding. */
  readonly file: string
  /**
   * A literal that must be on the line where the binding is decided: the key
   * check, the menu accelerator or the route entry. This is what makes drift RED.
   */
  readonly expect: string
  /**
   * How the test finds that line. There is no line number on purpose: a stored
   * number moved with every edit above a handler, every lane had to re-sync
   * it, and stale numbers were a recurring integration red (lot D, R1).
   *  - Omitted: `expect` names the place by itself, so it must be on exactly
   *    one code line of `file`.
   *  - Set: exactly one line of `file` must read `anchor` (surrounding
   *    whitespace ignored), and `expect` must be on the first code line below
   *    it. The anchor is either a `// shortcut: <row-id>` comment placed
   *    directly above the binding, used where the literal alone would name
   *    more than one place, or a line the binding already carries (a menu
   *    item's keymap id, the guard of a submit path).
   */
  readonly anchor?: string
}

export type CodevalancheKeyboardShortcutGroupId =
  | "global"
  | "panels"
  | "composer"
  | "slash-menu"
  | "palette"
  | "model-picker"
  | "diff-review"
  | "attachments"
  | "editor"
  | "preview"
  | "start"
  | "navigation"
  | "view"

/**
 * Whether the user may move a binding, and through WHICH authority.
 *
 * The kind is not decoration: it names the mechanism that will honour an
 * override. `studio` means the handler asks `matchCodevalancheKeyboardCommand`;
 * `desktop-menu` means the native menu template resolves its accelerator from
 * the saved keymap where the shell builds that menu (macOS), and the renderer
 * door in `keyboard-desktop-menu.ts` matches it everywhere else (Windows).
 * `fixed` is the honest answer for a binding neither
 * mechanism reaches, and it must say why -- a control that is simply absent,
 * with no reason beside it, reads as a missing feature rather than a decision.
 */
type CodevalancheKeyboardShortcutRebind =
  | { readonly kind: "studio" }
  | { readonly kind: "desktop-menu" }
  | { readonly kind: "fixed"; readonly reason: string
    /** The Studio's one matcher answers this chord; without it the row's own surface listens. */
    readonly studioAnswers?: true }

export type CodevalancheKeyboardShortcutRow = {
  readonly id: string
  readonly group: CodevalancheKeyboardShortcutGroupId
  readonly label: string
  readonly description: string
  readonly searchTerms?: string
  readonly surface: CodevalancheKeyboardShortcutSurface
  readonly reach: CodevalancheKeyboardShortcutReach
  readonly rebind: CodevalancheKeyboardShortcutRebind
  readonly chords: readonly CodevalancheKeyboardChord[]
  readonly provenance: readonly CodevalancheKeyboardShortcutProvenance[]
}

export type CodevalancheKeyboardShortcutGroup = {
  readonly id: CodevalancheKeyboardShortcutGroupId
  readonly title: string
  readonly rows: readonly CodevalancheKeyboardShortcutRow[]
}

/**
 * THE ONE PLATFORM MAPPING.
 *
 * Every glyph a user sees comes from here. No row, and no component, may spell
 * a modifier out: a row that hard-codes "Ctrl" renders wrongly on macOS the
 * moment Codevalanche ships there, and a row that hard-codes the Command glyph
 * renders wrongly on Windows, which is the platform Codevalanche ships today.
 */
export const CODEVALANCHE_KEYBOARD_PLATFORM_RENDERING: {
  readonly [P in CodevalancheKeyboardPlatform]: {
    readonly modifierOrder: readonly CodevalancheKeyboardModifier[]
    readonly separator: string
    readonly tokens: Readonly<Record<string, string>>
  }
} = {
  mac: {
    modifierOrder: ["ctrl", "alt", "shift", "mod"],
    separator: "",
    tokens: {
      mod: "⌘",
      ctrl: "⌃",
      alt: "⌥",
      shift: "⇧",
      Enter: "↩",
      Escape: "esc",
      ArrowUp: "↑",
      ArrowDown: "↓",
      Home: "↖",
      End: "↘",
    },
  },
  other: {
    modifierOrder: ["mod", "ctrl", "alt", "shift"],
    separator: "+",
    tokens: {
      mod: "Ctrl",
      ctrl: "Ctrl",
      alt: "Alt",
      shift: "Shift",
      Enter: "Enter",
      Escape: "Esc",
      ArrowUp: "↑",
      ArrowDown: "↓",
      Home: "Home",
      End: "End",
    },
  },
}

/** Like each row's label, description and fixed reason: a Settings key, said in the reader's language by the panel (#205). */
export const CODEVALANCHE_KEYBOARD_SHORTCUT_GROUP_TITLES: Readonly<Record<CodevalancheKeyboardShortcutGroupId, string>> = {
  global: "settings.shortcuts.groups.global",
  panels: "settings.shortcuts.groups.panels",
  composer: "settings.shortcuts.groups.composer",
  "slash-menu": "settings.shortcuts.groups.slash-menu",
  palette: "settings.shortcuts.groups.palette",
  "model-picker": "settings.shortcuts.groups.model-picker",
  "diff-review": "settings.shortcuts.groups.diff-review",
  attachments: "settings.shortcuts.groups.attachments",
  editor: "settings.shortcuts.groups.editor",
  preview: "settings.shortcuts.groups.preview",
  start: "settings.shortcuts.groups.start",
  navigation: "settings.shortcuts.groups.navigation",
  view: "settings.shortcuts.groups.view",
}

/** Display order of the groups. A group id missing here is a registry defect. */
export const CODEVALANCHE_KEYBOARD_SHORTCUT_GROUP_ORDER: readonly CodevalancheKeyboardShortcutGroupId[] = [
  "global",
  "panels",
  "composer",
  "slash-menu",
  "palette",
  "model-picker",
  "diff-review",
  "attachments",
  "editor",
  "preview",
  "start",
  "navigation",
  "view",
]

export function listCodevalancheKeyboardShortcuts(): readonly CodevalancheKeyboardShortcutRow[] {
  return CODEVALANCHE_KEYBOARD_SHORTCUTS
}

/**
 * A platform-free identity for a chord, used as a stable React key and as the
 * unit of conflict detection. Modifiers are ordered so `mod+shift` and
 * `shift+mod` are one chord and not two.
 */
export function formatCodevalancheKeyboardChordId(input: CodevalancheKeyboardChord): string {
  const order: readonly CodevalancheKeyboardModifier[] = ["mod", "ctrl", "alt", "shift"]
  const modifiers = order.filter((modifier) => input.modifiers.includes(modifier))
  return [...modifiers, input.key.toLocaleLowerCase("en-US")].join("+")
}

/**
 * The chord as the running platform delivers it. Off macOS `mod` IS Control,
 * so an explicit `ctrl` binding and a cross-platform `mod` binding on the same
 * key are the same physical keypress even though they have different source
 * semantics. Collapsing them here is what makes real collisions visible.
 */
export function formatCodevalancheKeyboardEffectiveChordId(
  input: CodevalancheKeyboardChord,
  platform: CodevalancheKeyboardPlatform,
): string {
  if (platform === "mac") return formatCodevalancheKeyboardChordId(input)
  const modifiers = input.modifiers.map((modifier) => (modifier === "mod" ? "ctrl" : modifier))
  return formatCodevalancheKeyboardChordId({ modifiers, key: input.key })
}

export function formatCodevalancheKeyboardChord(
  input: CodevalancheKeyboardChord,
  platform: CodevalancheKeyboardPlatform,
): string {
  const rendering = CODEVALANCHE_KEYBOARD_PLATFORM_RENDERING[platform]
  const modifiers = rendering.modifierOrder
    .filter((modifier) => input.modifiers.includes(modifier))
    .map((modifier) => rendering.tokens[modifier] || modifier)
  const key = rendering.tokens[input.key] || input.key
  return [...modifiers, key].join(rendering.separator)
}

export function formatCodevalancheKeyboardShortcutChords(
  row: CodevalancheKeyboardShortcutRow,
  platform: CodevalancheKeyboardPlatform,
): readonly string[] {
  return row.chords.map((entry) => formatCodevalancheKeyboardChord(entry, platform))
}

/**
 * A compact registry-backed label for surfaces that show one action inline.
 *
 * `rows` exists so a caller can pass the rows AFTER the user's keymap has been
 * applied. Without it every inline hint in the product -- the title-bar menus,
 * the command palette, the side-panel launcher -- would keep printing the
 * shipped chord after the user moved it, which is the stale-list defect this
 * whole registry exists to prevent, reintroduced one hint at a time.
 */
export function formatCodevalancheKeyboardShortcutById(
  rowId: string,
  platform: CodevalancheKeyboardPlatform,
  rows: readonly CodevalancheKeyboardShortcutRow[] = CODEVALANCHE_KEYBOARD_SHORTCUTS,
): string | null {
  const row = rows.find((entry) => entry.id === rowId)
  return row ? formatCodevalancheKeyboardShortcutChords(row, platform).join(" / ") : null
}

export function listCodevalancheKeyboardShortcutGroups(
  rows: readonly CodevalancheKeyboardShortcutRow[] = CODEVALANCHE_KEYBOARD_SHORTCUTS,
): readonly CodevalancheKeyboardShortcutGroup[] {
  return CODEVALANCHE_KEYBOARD_SHORTCUT_GROUP_ORDER
    .map((id) => ({
      id,
      title: CODEVALANCHE_KEYBOARD_SHORTCUT_GROUP_TITLES[id],
      rows: rows.filter((row) => row.group === id),
    }))
    .filter((group) => group.rows.length > 0)
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("en-US")
    .trim()
    .replace(/\s+/gu, " ")
}

/**
 * Search across the label, description, group title (as `describeGroup` says it) and the rendered
 * chords, so typing the chord a user already knows finds the action it performs.
 */
export function filterCodevalancheKeyboardShortcuts(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  rawQuery: string,
  platform: CodevalancheKeyboardPlatform,
  describeGroup: (group: CodevalancheKeyboardShortcutGroupId) => string = () => "",
): readonly CodevalancheKeyboardShortcutRow[] {
  const query = normalizeSearchText(rawQuery)
  if (!query) return rows
  const tokens = query.split(" ")
  return rows.filter((row) => {
    const haystack = normalizeSearchText([
      row.label,
      row.description,
      describeGroup(row.group),
      row.searchTerms,
      row.id,
      ...formatCodevalancheKeyboardShortcutChords(row, platform),
      ...row.chords.map((entry) => formatCodevalancheKeyboardChordId(entry)),
    ].join(" "))
    return tokens.every((token) => haystack.includes(token))
  })
}

export type CodevalancheKeyboardChordCollision = {
  /** The effective chord, as `formatCodevalancheKeyboardEffectiveChordId` writes it. */
  readonly chordId: string
  /** Every row id claiming it, in registry order. */
  readonly rowIds: readonly string[]
}

/**
 * Rows that claim the same physical keypress on `platform`.
 *
 * WHAT DEFECT THIS PREVENTS. Two authorities can bind one chord without either
 * knowing: the Studio keydown handlers and the Electron menu template never
 * see each other. Surfacing the overlap keeps the panel from presenting a
 * contested chord as if it belonged to one action.
 *
 * Only `global` rows are compared. Two focus-scoped surfaces sharing a key are
 * not in contention, and reporting them as if they were would bury the two
 * real overlaps under a dozen false ones.
 */
export function findCodevalancheKeyboardChordCollisions(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  platform: CodevalancheKeyboardPlatform,
): readonly CodevalancheKeyboardChordCollision[] {
  const claims = new Map<string, string[]>()
  for (const row of rows) {
    if (row.reach !== "global") continue
    for (const entry of row.chords) {
      const chordId = formatCodevalancheKeyboardEffectiveChordId(entry, platform)
      const claimants = claims.get(chordId)
      if (claimants) {
        if (!claimants.includes(row.id)) claimants.push(row.id)
        continue
      }
      claims.set(chordId, [row.id])
    }
  }
  return [...claims.entries()]
    .filter(([, rowIds]) => rowIds.length > 1)
    .map(([chordId, rowIds]) => ({ chordId, rowIds }))
}

/** Row ids sharing a chord with `rowId` on `platform`, for the "also bound to" note. */
export function listCodevalancheKeyboardChordRivals(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  rowId: string,
  platform: CodevalancheKeyboardPlatform,
): readonly string[] {
  const rivals: string[] = []
  for (const collision of findCodevalancheKeyboardChordCollisions(rows, platform)) {
    if (!collision.rowIds.includes(rowId)) continue
    for (const candidate of collision.rowIds) {
      if (candidate !== rowId && !rivals.includes(candidate)) rivals.push(candidate)
    }
  }
  return rivals
}

/**
 * Which platform's labels to render. Pure: the caller passes `navigator` (or
 * anything shaped like it) so this stays testable and server-safe.
 */
export function resolveCodevalancheKeyboardPlatform(
  input: { readonly platform?: string | null; readonly userAgent?: string | null } | null | undefined,
): CodevalancheKeyboardPlatform {
  const probe = `${input?.platform || ""} ${input?.userAgent || ""}`
  return /mac|iphone|ipad|ipod/i.test(probe) ? "mac" : "other"
}
