/**
 * What Ctrl+C means inside the terminal pane.
 *
 * Every terminal on every platform has had to answer the same question, and
 * they all answer it the same way, because Ctrl+C is the interrupt key and
 * Ctrl+C is also the copy key: with a selection it copies, without one it
 * interrupts. Windows Terminal, VS Code's terminal, iTerm2 and GNOME Terminal
 * all behave this way, and a terminal that picks differently is a terminal
 * whose users lose work to muscle memory.
 *
 * This resolver is pure and lives beside the surface rather than inside it so
 * the mapping can be tested as a mapping — a keyboard rule proved by rendering
 * xterm is a rule nobody re-checks.
 *
 * WHY IT IS NOT ENOUGH TO LET xterm SEND 0x03. It would work — the host now
 * turns that byte into a real Ctrl+C. But `interrupt` is a typed operation that
 * is acknowledged or refused and that carries the authority's escalation, and
 * an unobservable byte on the input queue carries neither. The same reason the
 * protocol has an `interrupt` frame at all.
 */

export const TERMINAL_INPUT_SESSION_ATTRIBUTE = "data-codevalanche-terminal-session"
export const TERMINAL_STARTUP_INPUT_EVENT = "codevalanche-terminal-startup-input"

/** What the terminal pane should do with a key event. */
export type CodevalancheStudioPtyKeyAction =
  /** Send the typed `interrupt` operation. Ctrl+C with nothing selected. */
  | "interrupt"
  /** Let the platform copy the selection. Ctrl+C with a selection. */
  | "copy"
  /** Open find in the output. Ctrl+F, as in VS Code's terminal. */
  | "find"
  /** Not ours: xterm handles it as it always has. */
  | "passthrough"

export interface CodevalancheStudioPtyKeyEvent {
  readonly type: string
  readonly key: string
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
}

export interface CodevalancheStudioPtyKeyContext {
  /** Whether the terminal currently holds a text selection. */
  readonly hasSelection: boolean
}

/**
 * The whole mapping, in the order the cases actually matter.
 *
 * Deliberate exclusions, each of which would be a bug if included:
 *   - `keyup`/`keypress`: acting on both edges of one press sends two
 *     interrupts, and the second would escalate to a kill.
 *   - Ctrl+Shift+C: the terminal's own copy binding on Windows and Linux, and
 *     never an interrupt — it must reach xterm untouched.
 *   - anything with Alt or Meta held: those are different chords the user aimed
 *     somewhere else.
 */
export function resolveCodevalancheStudioPtyKeyAction(
  event: CodevalancheStudioPtyKeyEvent,
  context: CodevalancheStudioPtyKeyContext,
): CodevalancheStudioPtyKeyAction {
  if (event.type !== "keydown") return "passthrough"
  if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return "passthrough"
  if (event.key === "f" || event.key === "F") return "find"
  // `key` is case-sensitive and is "c" for Ctrl+C; Ctrl+Shift+C reports "C" and
  // is already excluded by the shift check above.
  if (event.key !== "c" && event.key !== "C") return "passthrough"
  return context.hasSelection ? "copy" : "interrupt"
}
