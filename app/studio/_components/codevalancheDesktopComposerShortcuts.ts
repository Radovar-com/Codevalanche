import {
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
  matchCodevalancheKeyboardCommand,
  type CodevalancheKeyboardContext,
  type CodevalancheKeyboardKeymap,
} from "../../../lib/ui/keyboard-keymap.ts"
import {
  listCodevalancheKeyboardShortcuts,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardPlatform,
} from "../../../lib/ui/keyboard-shortcuts.ts"
import { resolveCodevalancheStudioComposerSendStop } from "./codevalancheStudioComposerSubmitGate.ts"

export type CodevalancheDesktopComposerShortcutCommand = "focus_composer"

/** Escape's Stop route also covers a recovery Continue before its new run id exists. */
export function shouldStopCodevalancheComposerOnEscape(input: {
  key: string
  isRunningAgent: boolean
  recoveryContinuePending: boolean
  pendingInitialStart?: boolean
}): boolean {
  if (input.key !== "Escape") return false
  const sendStop = resolveCodevalancheStudioComposerSendStop(input)
  return sendStop === "admitting" || sendStop === "running" || sendStop === "recovering"
}

export type CodevalancheDesktopComposerShortcutInput = {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  repeat?: boolean
}

/**
 * Which composer command a keypress runs, or null.
 *
 * The comparison this function used to hold -- `key === "i"` with a command
 * modifier -- was the reason the chord could not be changed. It now asks the
 * ONE matcher, so the registry row `focus-composer` and whatever the user
 * rebound it to are the same fact, and the settings screen is not describing a
 * literal buried three files away.
 *
 * The keymap is passed in rather than read here: this module stays pure, and
 * the component that owns the listener subscribes to keymap changes so a
 * rebind takes effect without a reload.
 */
export function resolveCodevalancheDesktopComposerShortcut(
  input: CodevalancheDesktopComposerShortcutInput,
  keymap: CodevalancheKeyboardKeymap = EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  platform: CodevalancheKeyboardPlatform = resolveCodevalancheKeyboardPlatform(
    typeof navigator === "undefined" ? null : navigator,
  ),
  context: CodevalancheKeyboardContext = EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
): CodevalancheDesktopComposerShortcutCommand | null {
  const command = matchCodevalancheKeyboardCommand(listCodevalancheKeyboardShortcuts(), keymap, input, platform, context)
  return command === "focus-composer" ? "focus_composer" : null
}
