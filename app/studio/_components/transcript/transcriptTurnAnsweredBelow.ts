type AnsweringTurn = {
  readonly role: string
  readonly body?: string
  readonly steerSegment?: { readonly open: boolean }
}

/**
 * Agent D (5 Dec 2026, T01): the empty stretch a live run opens under a
 * message steered into it (where its next steps go) is not an answer yet.
 * Counted as one, "Read by the agent" never showed for a message sent mid-run.
 */
function isAnswer(turn: AnsweringTurn): boolean {
  if (turn.role !== "assistant") return false
  return !(turn.steerSegment?.open && !(turn.body ?? "").trim())
}

/**
 * For each turn, whether an answer of the agent's stands below it in the
 * conversation. Maintainer, 5 Dec 2026 (1.1.78.2): "Read by the agent" stayed under
 * every message sent while the agent worked, forever. It is a passing state:
 * shown while the agent has read the message and not answered it yet, gone
 * once its answer (or a piece of it) is under the message -- live, after a
 * reload and in a second window alike, since all of them draw these turns.
 */
export function markCodevalancheTranscriptTurnsAnsweredBelow(turns: readonly AnsweringTurn[]): boolean[] {
  const marks = new Array<boolean>(turns.length).fill(false)
  let assistantBelow = false
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    marks[index] = assistantBelow
    if (isAnswer(turns[index]!)) assistantBelow = true
  }
  return marks
}
