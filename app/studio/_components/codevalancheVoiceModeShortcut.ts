import {
  applyCodevalancheKeyboardKeymapToRows,
  EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  matchCodevalancheKeyboardCommand,
  type CodevalancheKeyboardContext,
  type CodevalancheKeyboardKeymap,
  type CodevalancheKeyboardMatchEvent,
} from "../../../lib/ui/keyboard-keymap.ts"
import {
  formatCodevalancheKeyboardShortcutById,
  listCodevalancheKeyboardShortcuts,
  type CodevalancheKeyboardPlatform,
} from "../../../lib/ui/keyboard-shortcuts.ts"

/** The registry row that starts and stops voice mode. */
export const CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID = "voice-mode"

/**
 * Whether a keypress toggles voice mode.
 *
 * THE DEFECT THIS REPLACES (audit V-1). The chord used to be a hard-coded
 * Ctrl+Shift+V on a document listener that cancelled the key everywhere, so
 * "paste as plain text" in a text field — and paste itself in the terminal —
 * opened the microphone instead. The chord is now the registry's `voice-mode`
 * row (Ctrl+Shift+Space by default), decided by the ONE keymap matcher, so the
 * user can change it in Settings > Voice or Settings > Keyboard and every
 * change lands here without a reload.
 *
 * THE TERMINAL KEEPS ITS KEYS. A focused terminal sends every chord to the
 * shell; taking one there would both toggle voice mode and type into the
 * shell, so the chord stands down while a terminal has focus.
 */
export function resolveCodevalancheVoiceModeShortcut(
  event: CodevalancheKeyboardMatchEvent,
  keymap: CodevalancheKeyboardKeymap = EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  platform: CodevalancheKeyboardPlatform = "other",
  context: CodevalancheKeyboardContext = EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
): boolean {
  if (context.terminalFocus) return false
  const command = matchCodevalancheKeyboardCommand(listCodevalancheKeyboardShortcuts(), keymap, event, platform, context)
  return command === CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID
}

/**
 * The shortcut as the user has it now — the override when there is one,
 * `null` when they removed it — for the menu item and the Stop tooltip. Read
 * from the same keymap the matcher uses, so the hint and the key never differ.
 */
export function formatCodevalancheVoiceModeShortcut(
  keymap: CodevalancheKeyboardKeymap = EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  platform: CodevalancheKeyboardPlatform = "other",
): string | null {
  const label = formatCodevalancheKeyboardShortcutById(
    CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID,
    platform,
    applyCodevalancheKeyboardKeymapToRows(listCodevalancheKeyboardShortcuts(), keymap),
  )
  return label && label.length > 0 ? label : null
}
