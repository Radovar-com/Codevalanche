/**
 * PICKER-24n 0003 (25 Nov 2026, drum-18): which path last closed the model menu.
 *
 * The menu opened right after New task shuts by itself about a tenth of a
 * second later on the real app, and two fixes aimed at a guessed cause did not
 * help. Every close path writes its name here and the closed trigger carries it
 * as `data-model-picker-closed-by`, so the next run names the path instead of
 * leaving it to a third guess. Nothing is shown to the person.
 *
 * The trace named the late conversation switch after New task (PICKER 0004
 * fixed it there); the chat-state plumbing itself stays free of this module.
 */
export type CodevalancheModelPickerCloseReason =
  | "trigger"
  | "select"
  | "surface-dismiss"
  | "outside-press"
  | "escape"
  | "run-started"

let lastCloseReason: CodevalancheModelPickerCloseReason | null = null

export function noteCodevalancheModelPickerClose(reason: CodevalancheModelPickerCloseReason) {
  lastCloseReason = reason
}

export function readCodevalancheModelPickerCloseReason(): CodevalancheModelPickerCloseReason | null {
  return lastCloseReason
}
