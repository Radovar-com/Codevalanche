import assert from "node:assert/strict"
import test from "node:test"

import { resolveCodevalancheDesktopComposerShortcut, shouldStopCodevalancheComposerOnEscape } from "../../app/studio/_components/codevalancheDesktopComposerShortcuts.ts"
import {
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  setCodevalancheKeyboardBinding,
} from "../../lib/ui/keyboard-keymap.ts"

/**
 * The composer shortcut is decided by the keyboard registry plus the user's
 * keymap, so these cases pin BOTH halves: the command modifier means Command on
 * macOS and Control elsewhere -- never both, or a mac user rebinding to Control
 * would collide with the shipped Command chord and neither the settings screen
 * nor this suite could tell which one fired.
 *
 * The platform is passed explicitly rather than read from the host, so the
 * result of this suite does not depend on the machine it runs on.
 */

test("the command modifier focuses the prompt on each platform", () => {
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "i", ctrlKey: true }, EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, "other"),
    "focus_composer",
  )
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "I", metaKey: true }, EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, "mac"),
    "focus_composer",
  )
})

test("the other platform's modifier is not silently accepted", () => {
  // Control+I on macOS is a DIFFERENT chord from Command+I, and the shortcuts
  // screen shows the Command glyph there.
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "i", ctrlKey: true }, EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, "mac"),
    null,
  )
})

test("composer shortcut ignores plain I", () => {
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "i" }, EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, "other"),
    null,
  )
})

test("composer shortcut ignores shifted or composing input", () => {
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut(
      { key: "i", ctrlKey: true, shiftKey: true },
      EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
      "other",
    ),
    null,
  )
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut(
      { key: "i", metaKey: true, isComposing: true },
      EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
      "mac",
    ),
    null,
  )
})

test("composer shortcut ignores unrelated command shortcuts", () => {
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "k", ctrlKey: true }, EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, "other"),
    null,
  )
})

test("Escape reaches Stop for a synchronous pending start without a running render", () => {
  assert.equal(shouldStopCodevalancheComposerOnEscape({ key: "Escape", isRunningAgent: false,
    recoveryContinuePending: false, pendingInitialStart: true }), true)
  assert.equal(shouldStopCodevalancheComposerOnEscape({ key: "Escape", isRunningAgent: false,
    recoveryContinuePending: false, pendingInitialStart: false }), false)
})

test("a rebound chord focuses the prompt, and the shipped one stops", () => {
  const keymap = setCodevalancheKeyboardBinding(EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, "focus-composer", {
    chord: { modifiers: ["mod", "alt"], key: "I" },
    condition: null,
  })
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "i", ctrlKey: true, altKey: true }, keymap, "other"),
    "focus_composer",
  )
  assert.equal(
    resolveCodevalancheDesktopComposerShortcut({ key: "i", ctrlKey: true }, keymap, "other"),
    null,
    "the shipped chord must stop working once the user has moved it",
  )
})
