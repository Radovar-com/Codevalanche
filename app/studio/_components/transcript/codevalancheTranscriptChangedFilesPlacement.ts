/**
 * Mandate 5 Dec 2026, §5b.2 (T13): one changed-files card per turn, open on the
 * last turn only.
 *
 *  - A turn the person has already moved on from (one of their messages stands
 *    below it) shows its card folded to one line ("3 changed files +251 −226",
 *    preview, undo); the last turn keeps the folder tree open. The person's own
 *    click still flips either one (the stored toggle is XOR'd with this default).
 *  - The live timeline under the transcript draws its own "changes" row only
 *    while the run's answer does not already carry the card in the transcript,
 *    so the same run never shows two cards.
 */

/** For each turn, whether a message of the person's stands below it: its changed files fold to one line. */
export function markCodevalancheTranscriptTurnsBeforeLatestTurn(turns: readonly { readonly role: string }[]): boolean[] {
  const marks = new Array<boolean>(turns.length).fill(false)
  let personBelow = false
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    marks[index] = personBelow
    if (turns[index]!.role === "user") personBelow = true
  }
  return marks
}

/** Whether the card of changed files is folded: folded by default on an earlier turn, open on the last; a click flips it. */
export function isCodevalancheTranscriptChangedFilesFolded(input: { toggled: boolean; beforeLatestTurn: boolean }): boolean {
  return input.toggled !== input.beforeLatestTurn
}

/** Whether a transcript answer of this run already carries its changed files, so the live timeline must not draw a second card. */
export function isCodevalancheRunChangesCardInTranscript(
  turns: readonly { readonly role: string; readonly serverEntry?: { readonly relatedId?: string | null; readonly changedPaths?: readonly string[] | null } | null }[],
  runId: string | null | undefined,
): boolean {
  if (!runId) return false
  return turns.some((turn) => turn.role === "assistant" && turn.serverEntry?.relatedId === runId && (turn.serverEntry.changedPaths?.length ?? 0) > 0)
}

/**
 * §5b.8: the reader left the tail and the conversation's last turn changed since
 * (a new turn, or more words in the last one): the way back says "See what's new".
 */
export function isCodevalancheTranscriptNewBelow(input: { awayFromTail: boolean; tailWhenLeft: string | null; tail: string }): boolean {
  return input.awayFromTail && input.tailWhenLeft !== null && input.tailWhenLeft !== input.tail
}
