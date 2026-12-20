import type { CodevalancheStudioConversationReadModelTurn } from "../containers/codevalancheStudioConversationProjection"

type TurnIdentity = Pick<CodevalancheStudioConversationReadModelTurn, "id" | "role" | "runId"> & {
  steerSegment?: { index: number }
  serverEntry?: { projectsAction?: unknown } | null
}

/** Keep transient row state when the same answer receives its durable entry ID. */
export function codevalancheTranscriptTurnRenderKey(turn: TurnIdentity): string {
  if (turn.role === "assistant" && turn.runId && !turn.serverEntry?.projectsAction) {
    return JSON.stringify(["assistant-run", turn.runId, turn.steerSegment?.index ?? 0])
  }
  // User messages and action cards may legitimately share a run.
  return JSON.stringify(["entry", turn.id])
}

/**
 * The keys of a rendered window, each one once (1.1.69.4, owner 16 Nov 2026). Two
 * assistant rows of one run (its answer and the question it asked, or two live copies
 * of the answer) both read ("assistant-run", runId): React then left a stray copy of
 * the answer on screen whose Copy did nothing. The first row of a run keeps the run
 * key; any other row with the same key is keyed by its own entry id.
 */
export function codevalancheTranscriptTurnRenderKeys(turns: readonly TurnIdentity[]): string[] {
  const used = new Set<string>()
  return turns.map((turn) => {
    const preferred = codevalancheTranscriptTurnRenderKey(turn)
    let key = used.has(preferred) ? JSON.stringify(["entry", turn.id, turn.steerSegment?.index ?? 0]) : preferred
    for (let n = 1; used.has(key); n += 1) key = JSON.stringify(["entry", turn.id, turn.steerSegment?.index ?? 0, n])
    used.add(key)
    return key
  })
}
