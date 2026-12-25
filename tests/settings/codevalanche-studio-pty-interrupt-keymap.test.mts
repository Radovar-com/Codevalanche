/**
 * The terminal pane's Ctrl+C mapping.
 *
 * Graded as a mapping rather than through a rendered xterm on purpose: a
 * keyboard rule that can only be checked by mounting a canvas is a rule nobody
 * re-checks, and this one has exactly two branches that must never swap.
 *
 * The rule, which every terminal converged on for the same reason: Ctrl+C is
 * both the interrupt key and the copy key, so a selection decides. Copy when
 * there is one — otherwise a user who selected an error message to paste
 * somewhere would kill their build instead. Interrupt when there is not —
 * otherwise Ctrl+C in a terminal does nothing, which is the defect this branch
 * exists to close.
 */

import assert from "node:assert/strict"
import test from "node:test"

import {
  resolveCodevalancheStudioPtyKeyAction,
  type CodevalancheStudioPtyKeyEvent,
} from "../../app/studio/_components/codevalancheStudioPtyInterruptKeymap.ts"

function keyEvent(overrides: Partial<CodevalancheStudioPtyKeyEvent> = {}): CodevalancheStudioPtyKeyEvent {
  return {
    type: "keydown",
    key: "c",
    ctrlKey: true,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    ...overrides,
  }
}

test("Ctrl+C with no selection interrupts", () => {
  assert.equal(
    resolveCodevalancheStudioPtyKeyAction(keyEvent(), { hasSelection: false }),
    "interrupt",
  )
  // Both cases of the key: browsers report "c" for Ctrl+C, but the mapping must
  // not depend on a normalization it does not control.
  assert.equal(
    resolveCodevalancheStudioPtyKeyAction(keyEvent({ key: "C" }), { hasSelection: false }),
    "interrupt",
  )
})

test("Ctrl+C with a selection copies and never interrupts", () => {
  assert.equal(
    resolveCodevalancheStudioPtyKeyAction(keyEvent(), { hasSelection: true }),
    "copy",
    "killing a command because the user highlighted some of its output is the one unrecoverable mistake here",
  )
})

test("only the keydown edge acts, so one press is never two interrupts", () => {
  // Two interrupts from one press is not a cosmetic problem: the authority
  // reads a repeat as a request to escalate to a kill.
  for (const type of ["keyup", "keypress"]) {
    assert.equal(
      resolveCodevalancheStudioPtyKeyAction(keyEvent({ type }), { hasSelection: false }),
      "passthrough",
      `${type} must not act`,
    )
  }
})

test("Ctrl+Shift+C copies a selection and never interrupts", () => {
  for (const key of ["C", "c"]) {
    assert.equal(resolveCodevalancheStudioPtyKeyAction(keyEvent({ key, shiftKey: true }), { hasSelection: true }), "copy-selection")
    assert.equal(resolveCodevalancheStudioPtyKeyAction(keyEvent({ key, shiftKey: true }), { hasSelection: false }), "passthrough")
  }
})

test("every other chord reaches xterm untouched", () => {
  const untouched: Array<[string, Partial<CodevalancheStudioPtyKeyEvent>]> = [
    ["Ctrl+Alt+C", { altKey: true }],
    ["Ctrl+Meta+C", { metaKey: true }],
    ["a bare c", { ctrlKey: false }],
    ["Ctrl+V", { key: "v" }],
    ["Ctrl+D", { key: "d" }],
    ["Enter", { key: "Enter", ctrlKey: false }],
  ]
  for (const [label, overrides] of untouched) {
    for (const hasSelection of [false, true]) {
      assert.equal(
        resolveCodevalancheStudioPtyKeyAction(keyEvent(overrides), { hasSelection }),
        "passthrough",
        `${label} must pass through (selection: ${hasSelection})`,
      )
    }
  }
})

test("the mapping is total: it answers with one of exactly five actions", () => {
  // A resolver that can return undefined would make the surface's `=== "copy"`
  // branch decide by accident.
  const actions = new Set<string>()
  for (const type of ["keydown", "keyup"]) {
    for (const key of ["c", "C", "f", "v", "Enter"]) {
      for (const ctrlKey of [true, false]) {
        for (const shiftKey of [true, false]) {
          for (const hasSelection of [true, false]) {
            actions.add(
              resolveCodevalancheStudioPtyKeyAction(
                keyEvent({ type, key, ctrlKey, shiftKey }),
                { hasSelection },
              ),
            )
          }
        }
      }
    }
  }
  assert.deepEqual([...actions].sort(), ["copy", "copy-selection", "find", "interrupt", "passthrough"])
})

test("Ctrl+F opens find in the output; with Shift, Alt or on keyup it stays the shell's", () => {
  assert.equal(resolveCodevalancheStudioPtyKeyAction(keyEvent({ key: "f" }), { hasSelection: false }), "find")
  assert.equal(resolveCodevalancheStudioPtyKeyAction(keyEvent({ key: "F" }), { hasSelection: true }), "find")
  for (const overrides of [{ shiftKey: true }, { altKey: true }, { type: "keyup" }, { ctrlKey: false }]) {
    assert.equal(resolveCodevalancheStudioPtyKeyAction(keyEvent({ key: "f", ...overrides }), { hasSelection: false }), "passthrough")
  }
})
