/**
 * The user's keymap: the overrides laid on top of Codevalanche's shipped bindings.
 *
 * WHAT DEFECT THIS PREVENTS. A rebinding screen is worthless -- worse than
 * worthless -- if the handler that runs the command still compares against a
 * hard-coded key. So there is exactly ONE matcher here,
 * `matchCodevalancheKeyboardCommand`, and every rebindable Studio handler calls it
 * instead of spelling a key out. `lib/ui/keyboard-shortcuts.ts` says which rows
 * that covers (`rebind.kind === "studio"`), and
 * `tests/components/codevalanche-keyboard-keymap.test.mts` opens those handler files
 * and fails when one of them goes back to reading `event.key` itself.
 *
 * WHAT AN OVERRIDE IS. One row id maps to one binding: a chord, plus an
 * optional condition naming the surface it applies in. An override REPLACES the
 * row's shipped chords rather than adding to them, which is the only shape a
 * user can reason about from a settings row that shows one chord.
 *
 * Pure and dependency-free on purpose: the store, the panel, the handlers and
 * the test suite all read the same rules without pulling in React or the DOM.
 */

import {
  CODEVALANCHE_KEYBOARD_SHORTCUTS,
  formatCodevalancheKeyboardChordId,
  formatCodevalancheKeyboardEffectiveChordId,
  type CodevalancheKeyboardChord,
  type CodevalancheKeyboardModifier,
  type CodevalancheKeyboardPlatform,
  type CodevalancheKeyboardShortcutRow,
} from "./keyboard-shortcuts.ts"

/** Where the keymap is kept. Versioned, so a future shape change is a new key. */
export const CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY = "codevalanche-keymap-v1"

// ---------------------------------------------------------------------------
// Conditions -- the "when" half of a binding
// ---------------------------------------------------------------------------

/**
 * The contexts a condition may name.
 *
 * THIS LIST IS SHORT ON PURPOSE. Every entry here is evaluated for real by
 * `evaluateCodevalancheKeyboardCondition` from state Codevalanche already has. A context
 * nobody computes would be a condition that silently never holds -- a shortcut
 * that stops working with no way for the user to find out why. When Studio
 * grows a new observable surface, it is added here AND to the context builder,
 * or not at all.
 */
export type CodevalancheKeyboardContextId =
  | "composerFocus"
  | "terminalFocus"
  | "sidePanelOpen"
  | "paletteOpen"

/**
 * Only the id: what a context means is said by Settings in the reader's
 * language (`settings.shortcuts.condition.*`, #205), never by a raw id.
 */
export type CodevalancheKeyboardContextOption = {
  readonly id: CodevalancheKeyboardContextId
}

export const CODEVALANCHE_KEYBOARD_CONTEXTS: readonly CodevalancheKeyboardContextOption[] = Object.freeze([
  Object.freeze({ id: "composerFocus" as const }),
  Object.freeze({ id: "terminalFocus" as const }),
  Object.freeze({ id: "sidePanelOpen" as const }),
  Object.freeze({ id: "paletteOpen" as const }),
])

export type CodevalancheKeyboardCondition = {
  readonly context: CodevalancheKeyboardContextId
  /** `!composerFocus` -- the binding applies everywhere EXCEPT that context. */
  readonly negated: boolean
}

/** What the running Studio can answer about itself, for a condition. */
export type CodevalancheKeyboardContext = Readonly<Record<CodevalancheKeyboardContextId, boolean>>

export const EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT: CodevalancheKeyboardContext = Object.freeze({
  composerFocus: false,
  terminalFocus: false,
  sidePanelOpen: false,
  paletteOpen: false,
})

function isCodevalancheKeyboardContextId(value: unknown): value is CodevalancheKeyboardContextId {
  return CODEVALANCHE_KEYBOARD_CONTEXTS.some((entry) => entry.id === value)
}

/**
 * Read a condition out of what the user typed.
 *
 * A rejected condition comes back REJECTED, naming what was not understood,
 * because the alternative -- dropping an unrecognised context silently --
 * produces a binding that looks saved and never fires. The sentence that says
 * so is Settings' own, in the reader's language (#205).
 */
export function parseCodevalancheKeyboardConditionText(
  raw: string,
): { readonly ok: true; readonly condition: CodevalancheKeyboardCondition | null }
  | { readonly ok: false; readonly context: string } {
  const text = raw.trim()
  if (text === "") return { ok: true, condition: null }
  const negated = text.startsWith("!")
  const context = (negated ? text.slice(1) : text).trim()
  if (!isCodevalancheKeyboardContextId(context)) {
    return { ok: false, context: context || text }
  }
  return { ok: true, condition: { context, negated } }
}

export function formatCodevalancheKeyboardConditionText(
  condition: CodevalancheKeyboardCondition | null,
): string {
  if (!condition) return ""
  return `${condition.negated ? "!" : ""}${condition.context}`
}

/** A binding with no condition applies everywhere. */
function evaluateCodevalancheKeyboardCondition(
  condition: CodevalancheKeyboardCondition | null,
  context: CodevalancheKeyboardContext,
): boolean {
  if (!condition) return true
  const holds = context[condition.context] === true
  return condition.negated ? !holds : holds
}

/**
 * Two conditions overlap unless one is the exact negation of the other.
 *
 * This is what lets a chord be shared honestly: `composerFocus` and
 * `!composerFocus` can never both hold, so binding two commands to one chord
 * that way is not a conflict and must not be reported as one.
 */
function codevalancheKeyboardConditionsOverlap(
  left: CodevalancheKeyboardCondition | null,
  right: CodevalancheKeyboardCondition | null,
): boolean {
  if (!left || !right) return true
  if (left.context !== right.context) return true
  return left.negated === right.negated
}

// ---------------------------------------------------------------------------
// The keymap
// ---------------------------------------------------------------------------

export type CodevalancheKeyboardBinding = {
  /**
   * `null` means the user removed the shortcut: the command keeps existing and
   * stays reachable from menus and the palette, but no key runs it.
   *
   * This is NOT the same as having no entry in the keymap. No entry means "use
   * whatever this build ships"; `null` is a decision the user made, and it has
   * to survive a restart or the shipped chord would quietly come back — which
   * is the whole reason a removal cannot be stored as a deletion.
   */
  readonly chord: CodevalancheKeyboardChord | null
  readonly condition: CodevalancheKeyboardCondition | null
}

export type CodevalancheKeyboardKeymap = Readonly<Record<string, CodevalancheKeyboardBinding>>

export const EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP: CodevalancheKeyboardKeymap = Object.freeze({})

const MODIFIERS: readonly CodevalancheKeyboardModifier[] = ["mod", "ctrl", "alt", "shift"]

function normalizeChord(value: unknown): CodevalancheKeyboardChord | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as { key?: unknown; modifiers?: unknown }
  if (typeof candidate.key !== "string" || !Array.isArray(candidate.modifiers)) return null
  const declared: readonly unknown[] = candidate.modifiers
  const modifiers = MODIFIERS.filter((modifier) => declared.includes(modifier))
  if (modifiers.length !== declared.length) return null
  const chord = { key: normalizeCapturedKey(candidate.key), modifiers: Object.freeze(modifiers) }
  return chordRejection(chord) ? null : Object.freeze(chord)
}

function normalizeCondition(value: unknown): CodevalancheKeyboardCondition | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as { context?: unknown; negated?: unknown }
  if (!isCodevalancheKeyboardContextId(candidate.context) || typeof candidate.negated !== "boolean") return null
  return Object.freeze({ context: candidate.context, negated: candidate.negated === true })
}

/**
 * Keep only what this build can honour: rows it still has, chords it can read,
 * and conditions it can evaluate.
 *
 * An override for a row that no longer exists is dropped rather than carried
 * forward, so a keymap written by a newer Codevalanche cannot resurrect a command
 * this one does not implement.
 */
export function normalizeCodevalancheKeyboardKeymap(
  value: unknown,
  rows: readonly CodevalancheKeyboardShortcutRow[] = CODEVALANCHE_KEYBOARD_SHORTCUTS,
): CodevalancheKeyboardKeymap {
  if (!value || typeof value !== "object") return EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP
  const rebindable = new Set(rows.filter(isCodevalancheKeyboardRowRebindable).map((row) => row.id))
  const normalized: Record<string, CodevalancheKeyboardBinding> = {}
  for (const [rowId, binding] of Object.entries(value as Record<string, unknown>)) {
    if (!rebindable.has(rowId) || !binding || typeof binding !== "object") continue
    const rawChord = (binding as { chord?: unknown }).chord
    const chord = normalizeChord(rawChord)
    // `chord: null` is an explicit removal and is kept. Anything else that
    // fails to normalize is corrupt storage, and dropping the entry is what
    // restores the shipped chord — the safe direction for unreadable data.
    if (!chord && rawChord !== null) continue
    const rawCondition = (binding as { condition?: unknown }).condition
    const condition = normalizeCondition(rawCondition)
    if (chord && rawCondition != null && !condition) continue
    normalized[rowId] = Object.freeze({ chord, condition })
  }
  return Object.freeze(normalized)
}

export function parseStoredCodevalancheKeyboardKeymap(
  raw: string | null | undefined,
  rows: readonly CodevalancheKeyboardShortcutRow[] = CODEVALANCHE_KEYBOARD_SHORTCUTS,
): CodevalancheKeyboardKeymap {
  if (typeof raw !== "string" || raw.trim() === "") return EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP
  try {
    return normalizeCodevalancheKeyboardKeymap(JSON.parse(raw), rows)
  } catch {
    return EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP
  }
}

export function serializeCodevalancheKeyboardKeymap(keymap: CodevalancheKeyboardKeymap): string {
  return JSON.stringify(keymap)
}

export function setCodevalancheKeyboardBinding(
  keymap: CodevalancheKeyboardKeymap,
  rowId: string,
  binding: CodevalancheKeyboardBinding,
): CodevalancheKeyboardKeymap {
  return Object.freeze({ ...keymap, [rowId]: Object.freeze({ ...binding }) })
}

export function clearCodevalancheKeyboardBinding(
  keymap: CodevalancheKeyboardKeymap,
  rowId: string,
): CodevalancheKeyboardKeymap {
  if (!(rowId in keymap)) return keymap
  const next = { ...keymap }
  delete next[rowId]
  return Object.freeze(next)
}

export function countCodevalancheKeyboardOverrides(keymap: CodevalancheKeyboardKeymap): number {
  return Object.keys(keymap).length
}

// ---------------------------------------------------------------------------
// Resolution -- shipped rows plus the user's overrides
// ---------------------------------------------------------------------------

export type CodevalancheKeyboardResolvedRow = {
  readonly row: CodevalancheKeyboardShortcutRow
  /** What the row is bound to NOW: the override when there is one. */
  readonly chords: readonly CodevalancheKeyboardChord[]
  readonly condition: CodevalancheKeyboardCondition | null
  readonly customised: boolean
}

export function isCodevalancheKeyboardRowRebindable(row: CodevalancheKeyboardShortcutRow): boolean {
  return row.rebind.kind !== "fixed"
}

export function resolveCodevalancheKeyboardShortcutRow(
  row: CodevalancheKeyboardShortcutRow,
  keymap: CodevalancheKeyboardKeymap,
): CodevalancheKeyboardResolvedRow {
  const override = isCodevalancheKeyboardRowRebindable(row) ? keymap[row.id] : undefined
  if (!override) {
    return { row, chords: row.chords, condition: null, customised: false }
  }
  return {
    row,
    // A removed shortcut resolves to NO chords. Every consumer already reads
    // this as a list, so an empty one means "nothing runs this" without a
    // single matcher, menu or renderer needing to learn a new state.
    chords: override.chord ? Object.freeze([override.chord]) : Object.freeze([]),
    condition: override.condition,
    customised: true,
  }
}

export function resolveCodevalancheKeyboardShortcutRows(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  keymap: CodevalancheKeyboardKeymap,
): readonly CodevalancheKeyboardResolvedRow[] {
  return rows.map((row) => resolveCodevalancheKeyboardShortcutRow(row, keymap))
}

/**
 * The registry as the user has it: shipped rows with overridden chords swapped
 * in.
 *
 * Every inline hint in the product -- title-bar menus, the command palette, the
 * side-panel launcher -- formats from these instead of the shipped rows, so a
 * rebind is visible everywhere the chord is printed and not just on the
 * settings screen.
 */
export function applyCodevalancheKeyboardKeymapToRows(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  keymap: CodevalancheKeyboardKeymap,
): readonly CodevalancheKeyboardShortcutRow[] {
  if (countCodevalancheKeyboardOverrides(keymap) === 0) return rows
  return rows.map((row) => {
    const resolved = resolveCodevalancheKeyboardShortcutRow(row, keymap)
    return resolved.customised ? { ...row, chords: resolved.chords } : row
  })
}

// ---------------------------------------------------------------------------
// Capture -- turning a keypress into a chord
// ---------------------------------------------------------------------------

export type CodevalancheKeyboardCaptureEvent = {
  readonly key: string
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly isComposing?: boolean
  readonly repeat?: boolean
  readonly getModifierState?: (key: string) => boolean
}

/**
 * Why a keypress cannot be a shortcut. A code, not a sentence (#205): the
 * recorder says it in the reader's language (`settings.shortcuts.capture.*`).
 */
export type CodevalancheKeyboardCaptureRejection = "tab" | "unreadable" | "needs-modifier" | "reserved"

export type CodevalancheKeyboardCaptureResult =
  | { readonly kind: "pending" }
  | { readonly kind: "chord"; readonly chord: CodevalancheKeyboardChord }
  | { readonly kind: "rejected"; readonly reason: CodevalancheKeyboardCaptureRejection }

const BARE_MODIFIER_KEYS = new Set(["Control", "Meta", "Alt", "Shift", "CapsLock", "OS", "Hyper", "Super"])
const FUNCTION_KEY = /^F([1-9]|1\d|2[0-4])$/

/**
 * Chords Codevalanche refuses to steal from the operating system.
 *
 * Taking these would strand the user: a rebind that swallows Quit or Close is
 * not recoverable from inside the application whose window it just broke.
 */
const RESERVED_CHORD_IDS: readonly string[] = ["mod+q", "mod+w", "alt+f4", "mod+alt+escape", "alt+tab", "mod+escape", "mod+alt+delete"]

function normalizeCapturedKey(key: string): string {
  if (key === " " || key === "Spacebar") return "Space"
  if (key.length === 1) return key.toLocaleUpperCase("en-US")
  return key
}

// Keep the recorder and stored bindings within the desktop host's
// normalize_accelerator_key vocabulary. Otherwise a successful save can
// silently omit a multimedia key or an upper-case expansion such as SS.
const NAMED_KEYS = new Set([
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape", "Enter", "Space",
  "Home", "End", "PageUp", "PageDown", "Backspace", "Delete", "Insert",
])

function chordRejection(chord: CodevalancheKeyboardChord): CodevalancheKeyboardCaptureRejection | null {
  const { key, modifiers } = chord
  if (!FUNCTION_KEY.test(key)) {
    if (!NAMED_KEYS.has(key) && !/^[^\p{Cc}\p{Cs}]$/u.test(key)) return "unreadable"
    if (!modifiers.some(modifier => modifier !== "shift")) return "needs-modifier"
  }
  return RESERVED_CHORD_IDS.includes(formatCodevalancheKeyboardChordId(chord)) ? "reserved" : null
}

/**
 * Read a chord out of a keypress, or say why that press cannot be one.
 *
 * `pending` is not a failure: it is the user holding a modifier down before
 * pressing the key, and a recorder that treated it as a rejection would flash
 * an error at somebody who is doing exactly the right thing.
 */
export function captureCodevalancheKeyboardChord(
  event: CodevalancheKeyboardCaptureEvent,
  platform: CodevalancheKeyboardPlatform,
): CodevalancheKeyboardCaptureResult {
  if (event.isComposing === true) return { kind: "pending" }
  if (event.getModifierState?.("AltGraph")) return { kind: "rejected", reason: "unreadable" }
  if (platform !== "mac" && event.metaKey) return { kind: "rejected", reason: "reserved" }
  if (BARE_MODIFIER_KEYS.has(event.key)) return { kind: "pending" }
  if (event.key === "Tab") {
    return { kind: "rejected", reason: "tab" }
  }
  if (event.key === "Dead" || event.key === "Unidentified") {
    return { kind: "rejected", reason: "unreadable" }
  }

  const modifiers: CodevalancheKeyboardModifier[] = []
  const commandPressed = platform === "mac" ? event.metaKey === true : event.ctrlKey === true
  if (commandPressed) modifiers.push("mod")
  if (platform === "mac" && event.ctrlKey === true) modifiers.push("ctrl")
  if (event.altKey === true) modifiers.push("alt")
  if (event.shiftKey === true) modifiers.push("shift")

  const key = normalizeCapturedKey(event.key)
  if (key === "/") { const shift = modifiers.indexOf("shift"); if (shift !== -1) modifiers.splice(shift, 1) }
  const chord: CodevalancheKeyboardChord = { modifiers, key }
  const reason = chordRejection(chord)
  if (reason) return { kind: "rejected", reason }
  return { kind: "chord", chord }
}

/**
 * The Settings field that records a shortcut. Every key pressed in it is the
 * shortcut being recorded, so a listener that runs before it (the New bar's
 * tab keys listen on the window) must leave the key alone (bug hunt 1.1.10:
 * Ctrl+Shift+Y and Ctrl+Tab could not be recorded, and Ctrl+W closed the
 * project tab instead).
 */
export const CODEVALANCHE_SHORTCUT_RECORDER_ATTRIBUTE = "data-codevalanche-shortcut-recorder"

export function isCodevalancheShortcutRecorderTarget(target: unknown): boolean {
  const closest = (target as { closest?: unknown } | null)?.closest
  if (typeof closest !== "function") return false
  return Boolean((closest as (selector: string) => unknown).call(target, `[${CODEVALANCHE_SHORTCUT_RECORDER_ATTRIBUTE}]`))
}

/**
 * What a keypress means to the recorder field: leave, commit, or record.
 *
 * This lives here and not in the component so that NO part of the settings UI
 * compares a key at all. Escape and Enter are the field's exits rather than
 * candidate chords, which is safe precisely because an unmodified key can never
 * be captured as one.
 */
export type CodevalancheKeyboardRecorderIntent = "cancel" | "commit" | "capture"

export function readCodevalancheKeyboardRecorderIntent(
  event: CodevalancheKeyboardCaptureEvent,
): CodevalancheKeyboardRecorderIntent {
  const bare = event.ctrlKey !== true && event.metaKey !== true && event.altKey !== true
  if (event.key === "Escape" && bare) return "cancel"
  if (event.key === "Enter" && bare && event.shiftKey !== true) return "commit"
  return "capture"
}

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

export type CodevalancheKeyboardConflict = {
  readonly rowId: string
  readonly label: string
  /** How the two contend, in one clause the panel can print after the label. */
  readonly scope: "everywhere" | "same-surface"
}

/**
 * Where a row's binding is live, for the purpose of contention.
 *
 * A `global` handler fires whatever has focus, so it contends with every other
 * binding on the same chord. A focus-scoped one only contends inside its own
 * group, because two scoped surfaces cannot hold focus at once -- reporting
 * those as conflicts would bury the real ones under a dozen false alarms.
 */
function conflictScope(row: CodevalancheKeyboardShortcutRow): string {
  return row.reach === "global" ? "global" : `group:${row.group}`
}

function scopesContend(left: CodevalancheKeyboardShortcutRow, right: CodevalancheKeyboardShortcutRow): boolean {
  if (left.reach === "global" || right.reach === "global") return true
  return conflictScope(left) === conflictScope(right)
}

/**
 * Every row that would answer the same keypress as `binding` on `rowId`.
 *
 * This is what the editor shows BEFORE a save, and what the panel badges on
 * both rows afterwards. It deliberately does not refuse the save: a user who
 * has read the warning may still want the chord, and taking the decision away
 * from them is how a settings screen becomes an argument.
 */
export function findCodevalancheKeyboardBindingConflicts(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  keymap: CodevalancheKeyboardKeymap,
  rowId: string,
  binding: CodevalancheKeyboardBinding,
  platform: CodevalancheKeyboardPlatform,
): readonly CodevalancheKeyboardConflict[] {
  const subject = rows.find((row) => row.id === rowId)
  if (!subject) return []
  // A shortcut with no keys cannot collide with one that has them.
  if (!binding.chord) return []
  const conflictId = (chord: CodevalancheKeyboardChord) => formatCodevalancheKeyboardEffectiveChordId(
    chord.key === "/" ? { ...chord, modifiers: chord.modifiers.filter(modifier => modifier !== "shift") } : chord,
    platform,
  )
  const chordId = conflictId(binding.chord)
  const conflicts: CodevalancheKeyboardConflict[] = []
  for (const resolved of resolveCodevalancheKeyboardShortcutRows(rows, keymap)) {
    if (resolved.row.id === rowId) continue
    if (!scopesContend(subject, resolved.row)) continue
    if (!codevalancheKeyboardConditionsOverlap(binding.condition, resolved.condition)) continue
    const claimsChord = resolved.chords.some(
      (chord) => conflictId(chord) === chordId,
    )
    if (!claimsChord) continue
    conflicts.push({
      rowId: resolved.row.id,
      label: resolved.row.label,
      scope: subject.reach === "global" || resolved.row.reach === "global" ? "everywhere" : "same-surface",
    })
  }
  return Object.freeze(conflicts)
}

/** The conflicts a row is currently in, for the badge the panel shows on it. */
export function listCodevalancheKeyboardRowConflicts(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  keymap: CodevalancheKeyboardKeymap,
  rowId: string,
  platform: CodevalancheKeyboardPlatform,
): readonly CodevalancheKeyboardConflict[] {
  const row = rows.find((entry) => entry.id === rowId)
  if (!row) return []
  const resolved = resolveCodevalancheKeyboardShortcutRow(row, keymap)
  const seen = new Set<string>()
  const conflicts: CodevalancheKeyboardConflict[] = []
  for (const chord of resolved.chords) {
    for (const conflict of findCodevalancheKeyboardBindingConflicts(
      rows,
      keymap,
      rowId,
      { chord, condition: resolved.condition },
      platform,
    )) {
      if (seen.has(conflict.rowId)) continue
      seen.add(conflict.rowId)
      conflicts.push(conflict)
    }
  }
  return Object.freeze(conflicts)
}

// ---------------------------------------------------------------------------
// The matcher -- the only place a Studio handler decides a key ran a command
// ---------------------------------------------------------------------------

export type CodevalancheKeyboardMatchEvent = CodevalancheKeyboardCaptureEvent & {
  /** The physical key (`KeyboardEvent.code`), for the fallback below. */
  readonly code?: string
}

/** The authorities a caller answers for. `fixed` rows are never matched. */
type CodevalancheKeyboardMatchKind = "studio" | "desktop-menu"

export type CodevalancheKeyboardMatchOptions = {
  /**
   * Which rows this handler runs. Studio's own doors answer `studio` rows
   * only (the default). `desktop-menu` rows are answered by the native menu
   * on macOS, and by the renderer door in `keyboard-desktop-menu.ts` where no
   * native menu is built (Windows): that door is the one caller that asks for
   * them, so a menu row can never fire twice.
   */
  readonly rebindKinds?: readonly CodevalancheKeyboardMatchKind[]
  /** A character typed into a text field wins over the physical shortcut. */
  readonly textInputTarget?: boolean
}

const STUDIO_MATCH_KINDS: readonly CodevalancheKeyboardMatchKind[] = Object.freeze(["studio"])

/**
 * The keys whose US position the shell's native accelerators follow.
 *
 * WHY A SECOND READING OF THE KEY. The matcher compares `event.key`, the
 * character the layout produced. With Shift held that is the SHIFTED
 * character: Ctrl+Shift+[ arrives as `{`, and Ctrl+Shift+= as `+`, so three
 * shipped rows (previous chat, next chat, zoom in) could never be pressed.
 * Off a US layout the same happens without Shift -- Ctrl+[ is Ctrl+ă on a
 * Romanian keyboard. The native menu never had this problem because its
 * accelerators are virtual-key codes, i.e. positions. So when the character
 * matches nothing, the position is tried: punctuation and digits always, and
 * letters only when the layout typed a non-Latin letter (a Latin layout's
 * letter is the letter the person meant -- AZERTY's A must not become Q).
 */
const PHYSICAL_PUNCTUATION_KEYS: Readonly<Record<string, string>> = Object.freeze({
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
})

function readPhysicalKey(event: CodevalancheKeyboardMatchEvent, textInputTarget: boolean): string | null {
  // Windows AltGr produces Ctrl+Alt and the layout's Latin letter. Keep that
  // character; a physical-key fallback would consume it as a shortcut.
  if (textInputTarget && event.ctrlKey && event.altKey && /^\p{Script=Latin}$/u.test(event.key)) return null
  const code = typeof event.code === "string" ? event.code : ""
  if (!code) return null
  const punctuation = PHYSICAL_PUNCTUATION_KEYS[code]
  if (punctuation) return punctuation
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit) return digit[1]
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter && event.key.length === 1 && event.key.charCodeAt(0) > 0x7f) return letter[1]
  return null
}

/**
 * The chord a live keypress IS, in the registry's vocabulary, or null while
 * the person is still reaching for a modifier. Shared by the matcher and by
 * the focus rules that decide whether a surface keeps a key.
 */
export function readCodevalancheKeyboardPressedChord(
  event: CodevalancheKeyboardMatchEvent,
  platform: CodevalancheKeyboardPlatform,
): CodevalancheKeyboardChord | null {
  if (BARE_MODIFIER_KEYS.has(event.key)) return null
  const modifiers: CodevalancheKeyboardModifier[] = []
  if (platform === "mac" ? event.metaKey === true : event.ctrlKey === true) modifiers.push("mod")
  if (platform === "mac" && event.ctrlKey === true) modifiers.push("ctrl")
  if (event.altKey === true) modifiers.push("alt")
  if (event.shiftKey === true) modifiers.push("shift")
  return { modifiers, key: normalizeCapturedKey(event.key) }
}

/**
 * Turn a live keypress into the command it runs, or null.
 *
 * EVERY rebindable Studio handler goes through this function. That is the whole
 * point of the keymap: a handler that kept its own comparison would ignore the
 * user's override and the settings row above it would be a lie.
 */
export function matchCodevalancheKeyboardCommand(
  rows: readonly CodevalancheKeyboardShortcutRow[],
  keymap: CodevalancheKeyboardKeymap,
  event: CodevalancheKeyboardMatchEvent,
  platform: CodevalancheKeyboardPlatform,
  context: CodevalancheKeyboardContext = EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
  options: CodevalancheKeyboardMatchOptions = {},
): string | null {
  if (event.isComposing === true || event.repeat === true || event.getModifierState?.("AltGraph")) return null
  if (platform !== "mac" && event.metaKey) return null
  const chord = readCodevalancheKeyboardPressedChord(event, platform)
  if (!chord) return null

  const kinds = options.rebindKinds ?? STUDIO_MATCH_KINDS
  const physicalKey = readPhysicalKey(event, options.textInputTarget === true)
  const pressedKeys = physicalKey && physicalKey !== chord.key ? [chord.key, physicalKey] : [chord.key]
  const resolvedRows = resolveCodevalancheKeyboardShortcutRows(rows, keymap)
  // The produced character first, over every row; the position only when the
  // character matched nothing. A row bound to `{` still wins over one bound to
  // `[` when the person typed `{`.
  for (const key of pressedKeys) {
    const pressed = formatCodevalancheKeyboardEffectiveChordId({ modifiers: chord.modifiers, key }, platform)
    // A saved exact binding wins over the layout convenience fallback.
    for (const allowShiftedSlash of [false, true]) {
      for (const resolved of resolvedRows) {
        const rebind = resolved.row.rebind
        if (rebind.kind === "fixed" ? !rebind.studioAnswers || !kinds.includes("studio") : !kinds.includes(rebind.kind)) continue
        if (!evaluateCodevalancheKeyboardCondition(resolved.condition, context)) continue
        const matches = resolved.chords.some(
          (candidate) => formatCodevalancheKeyboardEffectiveChordId(candidate, platform) === pressed
            || (allowShiftedSlash && key === "/" && event.key === "/" && !candidate.modifiers.includes("shift")
              && formatCodevalancheKeyboardEffectiveChordId(candidate, platform)
                === formatCodevalancheKeyboardEffectiveChordId({ modifiers: chord.modifiers.filter(modifier => modifier !== "shift"), key }, platform)),
        )
        if (matches) return resolved.row.id
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// The running Studio's answer to a condition
// ---------------------------------------------------------------------------

/** The marker a surface wears so a condition can name it. */
export const CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE = "data-codevalanche-keyboard-surface"

type CodevalancheKeyboardActiveElementLike = {
  closest(selector: string): unknown
}

export type CodevalancheKeyboardContextInput = {
  readonly activeElement?: CodevalancheKeyboardActiveElementLike | null
  readonly sidePanelOpen?: boolean
  readonly paletteOpen?: boolean
}

/**
 * What holds right now, read from the DOM and from the shell's own state.
 *
 * Focus is asked of the element itself rather than tracked in React state: a
 * mirror of "who has focus" is wrong the first time focus moves without a
 * handler firing, and a condition that is wrong is worse than one that does not
 * exist.
 */
export function buildCodevalancheKeyboardContext(
  input: CodevalancheKeyboardContextInput = {},
): CodevalancheKeyboardContext {
  const activeElement = input.activeElement
  const wears = (surface: string): boolean =>
    !!activeElement
    && typeof activeElement.closest === "function"
    && activeElement.closest(`[${CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE}="${surface}"]`) != null
  return Object.freeze({
    composerFocus: wears("composer"),
    terminalFocus: wears("terminal"),
    sidePanelOpen: input.sidePanelOpen === true,
    paletteOpen: input.paletteOpen === true,
  })
}
