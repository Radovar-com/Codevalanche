/**
 * Mandate "ordinea mesajelor" (Maintainer, 5 Dec 2026), §5b.7 Chat / T17:
 * "What followed my correction?". From a message sent while the agent worked,
 * the person can jump to the first row of the stretch the run wrote AFTER
 * reading it -- only when the run's own signal proves where that stretch
 * starts.
 *
 * The proof is the cut the run's read signal wrote (Codex's echo, Claude
 * Code's replay or confirmed pickup): the projection then puts a piece of the
 * answer, with words, right under the message (`afterSteer`). Without it the
 * boundary is unknown and nothing is offered:
 *  - a live run that has not written after the message yet only has an EMPTY
 *    open stretch under it, placed by time, not by a reading;
 *  - an old command finishing late stays in the stretch above and proves
 *    nothing about the message.
 * Messages taken together (consecutive, nothing of the agent's between them)
 * lead to the same stretch: the piece under the last of them -- but only those
 * the run acknowledged itself (`takenSteerIds`). Execuție 36, COR-V: A and B
 * sent in the same turn before the agent's first character, with a take-over
 * acknowledgement only for B, gave B's answer to A as well, because ANY match
 * in the group handed the destination to the whole group. Sharing the turn
 * proves nothing about A.
 */

const STEER_PREFIX = "desktop-run-steer:"

type ContinuationTurn = {
  readonly id: string
  readonly role: "user" | "assistant"
  readonly body: string
  readonly steerSegment?: {
    readonly afterSteer?: { readonly id: string } | null
    readonly takenSteerIds?: readonly string[]
  }
}

function steerIdOf(turn: ContinuationTurn): string | null {
  if (turn.role !== "user") return null
  const id = turn.id.trim().replace(/^message:/u, "")
  return id.startsWith(STEER_PREFIX) ? id : null
}

/** For each intervention turn id with a proven continuation, the id of that continuation's first row. */
export function resolveCodevalancheStudioSteerContinuations(turns: readonly ContinuationTurn[]): Map<string, string> {
  const targets = new Map<string, string>()
  let group: ContinuationTurn[] = []
  for (const turn of turns) {
    if (steerIdOf(turn)) {
      group.push(turn)
      continue
    }
    const segment = turn.role === "assistant" ? turn.steerSegment : undefined
    const afterSteer = segment?.afterSteer?.id ?? null
    if (afterSteer && turn.body.trim() && group.some((steer) => steerIdOf(steer) === afterSteer)) {
      // Each message by its own acknowledgement; a piece without the list proves only the one it opens under.
      const taken = new Set(segment?.takenSteerIds ?? [afterSteer])
      for (const steer of group) {
        const id = steerIdOf(steer)
        if (id && taken.has(id)) targets.set(steer.id, turn.id)
      }
    }
    group = []
  }
  return targets
}
