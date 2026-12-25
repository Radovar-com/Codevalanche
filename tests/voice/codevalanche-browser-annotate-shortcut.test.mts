import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT,
  requestCodevalancheStudioBrowserAnnotate,
} from "../../app/studio/_components/codevalancheStudioBrowserAnnotateShortcut.ts"
import { matchCodevalancheKeyboardCommand } from "../../lib/ui/keyboard-keymap.ts"
import { listCodevalancheKeyboardShortcuts } from "../../lib/ui/keyboard-shortcuts.ts"

test("browser-annotate is Ctrl+Shift+X, fixed, and never the chord of another row", () => {
  const rows = listCodevalancheKeyboardShortcuts()
  const row = rows.find((candidate) => candidate.id === "browser-annotate")
  assert.ok(row)
  assert.deepEqual(row.chords, [{ modifiers: ["mod", "shift"], key: "X" }])
  assert.equal(row.rebind.kind, "fixed")
  const same = rows.filter((candidate) => candidate.id !== row.id && candidate.surface === row.surface &&
    candidate.chords.some((chord) => chord.key === "X" && chord.modifiers.join() === "mod,shift"))
  assert.deepEqual(same, [])
})

test("the Studio keyboard answers Ctrl+Shift+X, the menu does not, and no other fixed row starts matching", () => {
  const rows = listCodevalancheKeyboardShortcuts()
  const chord = { key: "X", code: "KeyX", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }
  const match = (options = {}) => matchCodevalancheKeyboardCommand(rows, {} as never, chord as never, "other", undefined, options)
  assert.equal(match(), "browser-annotate")
  assert.equal(match({ textInputTarget: true }), "browser-annotate", "also while a message is being written")
  assert.equal(match({ rebindKinds: ["desktop-menu"] }), null)
  assert.deepEqual(rows.filter((row) => row.rebind.kind === "fixed" && row.rebind.studioAnswers).map((row) => row.id), ["browser-annotate"])
})

test("the request is used only when a Browser panel answers it, and only one panel answers", () => {
  const target = new EventTarget()
  assert.equal(requestCodevalancheStudioBrowserAnnotate(target), false, "no Browser panel: the key is left alone")
  let answered = 0
  const panel = (event: Event) => {
    if (event.defaultPrevented) return
    event.preventDefault()
    answered += 1
  }
  target.addEventListener(CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT, panel)
  target.addEventListener(CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT, (event) => panel(event))
  assert.equal(requestCodevalancheStudioBrowserAnnotate(target), true)
  assert.equal(answered, 1)
})
