/**
 * Whether the person is using the start screen right now (R3 F7, lot C · C2).
 *
 * WHAT WAS WRONG. The start screen is transitional: while no Tasks home exists
 * the shell shows it, POSTs the reserved Tasks workspace, and the moment that
 * workspace appears it swaps the screen for a spinner and redirects into the
 * Tasks home's draft composer. The text a person had typed lived only in the
 * start screen's own state, so a first sentence typed during that second or
 * two was thrown away with the screen, and the keystrokes that followed went
 * nowhere.
 *
 * THE RULE. The start screen stays while it is in use: while either of its text
 * boxes (the task box, the "Clone from GitHub" box) holds text, or while one of
 * them has focus. Focus counts because select-all + Delete empties the box
 * mid-edit; releasing on "empty" alone would redirect between two keystrokes.
 * An untouched start screen still gives way to the Tasks home exactly as
 * before, and nothing is carried anywhere: the words simply stay where the
 * person typed them, and Send takes them from there.
 *
 * Raw text, never trimmed: a box holding only spaces is still a box someone is
 * typing in.
 */

export type CodevalancheStudioStartScreenField = "prompt" | "github"

export type CodevalancheStudioStartScreenUse = {
  /** The task box, exactly as typed. */
  readonly prompt: string
  /** The "Clone from GitHub" box, exactly as typed. */
  readonly githubSource: string
  /** The text box that has focus, if any. */
  readonly focusedField: CodevalancheStudioStartScreenField | null
}

export function isCodevalancheStudioStartScreenInUse(use: CodevalancheStudioStartScreenUse): boolean {
  return use.prompt.length > 0 || use.githubSource.length > 0 || use.focusedField !== null
}
