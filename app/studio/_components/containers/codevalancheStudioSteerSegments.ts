/**
 * Item 2 (owner, 7 Oct 2026): a message steered into a running turn showed
 * BELOW the answer while the agent's later words kept growing the paragraphs
 * ABOVE it ("Receiving response · 13m 28s", then the person's three messages,
 * then nothing of what the agent said to them). The transcript held one
 * assistant entry per run, so everything the run streamed after a steer was
 * appended to text that sat above the steer.
 *
 * The run's own events say where the MODEL took the steer in, in order with
 * the answer deltas: Codex echoes the steered `userMessage` item (with the
 * Studio's `clientId`) when its next sampling includes it; Claude Code replays
 * the user message when it folds it into its next request
 * (`harness_steer_picked_up`, native replay). The stream handler marks the
 * answer at the first delta of a NEW item after that signal
 * (`AgentChatAssistantStreamSeam`), so text the model wrote before it read the
 * message stays above it, and what it wrote next goes below it. Only a harness
 * with no read signal (a Claude Code without native replay) falls back to the
 * delivery record, confirmed by its own pickup. The marks are offsets into the
 * bytes the run streamed; nothing here invents, reorders or rewrites model
 * text — it only decides which bubble shows which part of it.
 *
 * A mark whose steered message is not (yet) in the transcript splits nothing:
 * its text stays with the piece before it until the message is on screen.
 */

export type CodevalancheStudioSteerSegmentMark = {
  /** The steered message's transcript id, `desktop-run-steer:<runId>:<messageId>`. */
  readonly steerMessageId: string
  /** UTF-16 offset in the answer where the text written after that steer begins. */
  readonly at: number
}

export type CodevalancheStudioSteerSegmentPosition = {
  /** Order of this piece among the pieces of one answer. */
  readonly index: number
  readonly count: number
  /** The answer's run is still live (no piece of it is final yet). */
  readonly runLive: boolean
  /** The piece the run is writing into right now. */
  readonly open: boolean
  /** The whole answer these pieces were cut from: what its one Copy/Branch footer acts on. */
  readonly answerBody: string
  /**
   * Maintainer, 5 Dec 2026 (1.1.78.2): where this piece sits in the run, so it
   * draws the run's steps of its own stretch -- the steps before a steered
   * message above it, the ones after it below it -- instead of the whole list
   * standing at the bottom of the conversation, under the newest message.
   * `start`/`end` are offsets in `answerBody`; the steered message that opens
   * this stretch (null for the first) and the one that closes it (null for the
   * last), with the time each was sent.
   */
  readonly start?: number
  readonly end?: number
  readonly afterSteer?: { readonly id: string; readonly createdAt: string } | null
  readonly beforeSteer?: { readonly id: string; readonly createdAt: string } | null
  /**
   * Execuție 36, COR-V (5 Dec 2026): the steered messages whose OWN take-over
   * acknowledgement (a mark the run's read signal wrote) opens this piece --
   * `afterSteer` and any message read at the same point, whose own piece holds
   * no words. A message only delivered (placed under a live run by time) is
   * never here. "See what followed" leads only these messages to this piece.
   */
  readonly takenSteerIds?: readonly string[]
}

/**
 * Where an entry's answer is cut. `steerSegmentLead` is set only once the run
 * ended with an answer that is just its LAST item (Codex keeps the last
 * `agentMessage`, Claude its result): it holds the streamed words of the
 * earlier pieces -- bytes the person already saw -- and the marks then index
 * `steerSegmentLead + body`, the last one at the lead's end.
 */
export type CodevalancheStudioSteerSegmentedText = {
  readonly body: string
  readonly steerSegments?: readonly CodevalancheStudioSteerSegmentMark[]
  readonly steerSegmentLead?: string
}

type SegmentableTurn = {
  id: string
  runId?: string | null
  role: "user" | "assistant"
  body: string
  createdAt: string
  liveStatus: unknown
  terminalVerdict: unknown
  steerSegment?: CodevalancheStudioSteerSegmentPosition
}

const STEER_MESSAGE_ID_PREFIX = "desktop-run-steer:"

/** The transcript id the steer route gives the message a delivery record names. */
export function buildCodevalancheStudioSteerMessageId(runId: string, messageId: string): string | null {
  const run = runId.trim()
  const message = messageId.trim()
  if (!run || !message) return null
  return `${STEER_MESSAGE_ID_PREFIX}${run}:${message}`
}

function normalizeSteerTurnId(id: string | null | undefined): string {
  const value = (id ?? "").trim().replace(/^message:/u, "")
  return value.startsWith(STEER_MESSAGE_ID_PREFIX) ? value : ""
}

/**
 * A piece of an answer other than its last: it shares the answer's entries, so
 * readers that list entries (not pieces) skip it to see each entry once.
 */
export function isCodevalancheStudioEarlierSteerSegment(turn: { steerSegment?: CodevalancheStudioSteerSegmentPosition }): boolean {
  return Boolean(turn.steerSegment && turn.steerSegment.index < turn.steerSegment.count - 1)
}

/** Well-formed marks for `body`, in stream order; a mark out of order or past the text is dropped. */
function readCodevalancheStudioSteerSegmentMarks(
  marks: readonly CodevalancheStudioSteerSegmentMark[] | null | undefined,
  body: string,
): CodevalancheStudioSteerSegmentMark[] {
  const read: CodevalancheStudioSteerSegmentMark[] = []
  const seen = new Set<string>()
  let previous = 0
  for (const mark of marks ?? []) {
    const id = normalizeSteerTurnId(mark?.steerMessageId)
    if (!id || seen.has(id) || !Number.isSafeInteger(mark.at)) continue
    if (mark.at < previous || mark.at > body.length) continue
    seen.add(id)
    previous = mark.at
    read.push({ steerMessageId: id, at: mark.at })
  }
  return read
}

/**
 * Marks appended at `at` for steers not yet marked on this answer, in text
 * order (a mark confirmed late by a fallback pickup may lie before a newer one).
 */
export function appendCodevalancheStudioSteerSegmentMarks(
  marks: readonly CodevalancheStudioSteerSegmentMark[] | null | undefined,
  steerMessageIds: readonly string[],
  at: number,
): CodevalancheStudioSteerSegmentMark[] {
  const next = [...(marks ?? [])]
  for (const steerMessageId of steerMessageIds) {
    if (!next.some((mark) => mark.steerMessageId === steerMessageId)) next.push({ steerMessageId, at: Math.max(0, at) })
  }
  return next.map((mark, order) => ({ mark, order }))
    .sort((left, right) => left.mark.at - right.mark.at || left.order - right.order)
    .map(({ mark }) => mark)
}

/**
 * The cut still true of `nextBody` when the same answer is rewritten -- its
 * run ended, it was stopped or it failed -- or null, and the answer is shown
 * whole again rather than cut at offsets that no longer point at the same
 * words:
 *  - every character up to the last mark is unchanged (a stopped or failed
 *    turn keeps the words it showed); a rewrite that only trimmed the leading
 *    blank space shifts the marks with it;
 *  - or the new body is the streamed text's LAST item (the final answer a
 *    harness keeps), lying wholly after the last mark: the earlier pieces are
 *    kept as the streamed words they were (`steerSegmentLead`), the last piece
 *    becomes the final answer.
 */
export function carryCodevalancheStudioSteerSegments(
  previous: CodevalancheStudioSteerSegmentedText,
  nextBody: string,
): { steerSegments: CodevalancheStudioSteerSegmentMark[]; steerSegmentLead?: string } | null {
  const lead = previous.steerSegmentLead ?? ""
  const streamed = lead + previous.body
  const marks = readCodevalancheStudioSteerSegmentMarks(previous.steerSegments, streamed)
  if (marks.length === 0) return null
  const through = marks[marks.length - 1]!.at
  const prefix = streamed.slice(0, through)
  if (!lead) {
    if (nextBody.startsWith(prefix)) return { steerSegments: marks }
    const shift = prefix.length - prefix.trimStart().length
    if (shift > 0 && nextBody.startsWith(prefix.slice(shift))) {
      return { steerSegments: marks.map((mark) => ({ ...mark, at: Math.max(0, mark.at - shift) })) }
    }
  }
  const tail = streamed.trimEnd()
  const final = nextBody.trim()
  if (final && tail.endsWith(final) && tail.length - final.length >= through) {
    return { steerSegments: marks, steerSegmentLead: prefix }
  }
  // Agent D (5 Dec 2026, T03): the final answer came before the stream's last
  // fragment -- what was streamed after the last mark is only the start of it.
  // The earlier pieces are still the words streamed before; dropping the cut
  // lost ALFA from the chat until a reload.
  if (!lead && final && final.startsWith(streamed.slice(through).trim())) {
    return { steerSegments: marks, steerSegmentLead: prefix }
  }
  return null
}

/**
 * What to cut for display, for a turn whose entry carries the marks: its own
 * words, or the server's copy of them. The server's copy is cut only while it
 * still holds the same words -- up to the last mark, or, after a final-answer
 * rewrite, starting with that final answer. Null shows the answer whole.
 */
export function resolveCodevalancheStudioSteerSegmentSource(
  entry: CodevalancheStudioSteerSegmentedText,
  shownBody: string,
): { marks: CodevalancheStudioSteerSegmentMark[]; body: string } | null {
  const lead = entry.steerSegmentLead ?? ""
  const marks = readCodevalancheStudioSteerSegmentMarks(entry.steerSegments, lead + entry.body)
  if (marks.length === 0) return null
  const through = marks[marks.length - 1]!.at
  if (lead) {
    if (through !== lead.length || !shownBody.startsWith(entry.body.trimEnd())) return null
    return { marks, body: lead + shownBody }
  }
  return shownBody.startsWith(entry.body.slice(0, through)) ? { marks, body: shownBody } : null
}

/**
 * Cuts each marked answer into the pieces its steers separate and puts each
 * piece where it was written: the text before the first steer where the
 * answer begins (or just above that steer when the answer was ordered after
 * it), and each later piece right under the steered message that preceded it.
 *
 * The LAST piece keeps the answer's own id, live status and verdict, because
 * that is the piece the run is still writing, and the one a finished answer's
 * copy/branch footer belongs to. Earlier pieces are closed and carry neither.
 */
export function expandCodevalancheStudioSteerSegments<T extends SegmentableTurn>(
  turns: readonly T[],
  readMarks: (turn: T) => { readonly marks: readonly CodevalancheStudioSteerSegmentMark[]; readonly body: string } | null,
): T[] {
  // Splitting changes only assistant rows. All original rows keep their
  // relative order, so use original indices throughout and emit once at the end.
  const steerIndexById = new Map<string, number>()
  turns.forEach((candidate, index) => {
    if (candidate.role !== "user") return
    const id = normalizeSteerTurnId(candidate.id)
    if (id && !steerIndexById.has(id)) steerIndexById.set(id, index)
  })
  if (!steerIndexById.size) return [...turns]
  const replaced = new Set<number>()
  const before = new Map<number, T[]>()
  const afterSlots = new Map<number, T[]>()
  function place(slots: Map<number, T[]>, index: number, row: T) {
    const rows = slots.get(index)
    if (rows) rows.push(row)
    else slots.set(index, [row])
  }
  for (const [ownIndex, turn] of turns.entries()) {
    if (turn.role !== "assistant") continue
    const runLive = turn.liveStatus !== null && turn.liveStatus !== undefined
    const read = readMarks(turn)
    // Maintainer, 5 Dec 2026 (1.1.78.2): a message steered into a LIVE run that the
    // agent has not written after yet still ends the answer's stretch -- the
    // steps the run takes after it are drawn under it, not above it. It cuts
    // at the answer's end; nothing of the words moves.
    const source = read ?? (runLive ? { marks: [], body: turn.body } : null)
    if (!source) continue
    const marks = readCodevalancheStudioSteerSegmentMarks(source.marks, source.body)
      .filter((mark) => steerIndexById.has(mark.steerMessageId))
    // Marks the run's read signal wrote; the ones added below for a live run only place a stretch by time.
    const acknowledged = new Set(marks.map((mark) => mark.steerMessageId))
    if (runLive && turn.runId) {
      const prefix = `${STEER_MESSAGE_ID_PREFIX}${turn.runId}:`
      for (const [id, index] of steerIndexById) {
        if (index > ownIndex && id.startsWith(prefix) && !acknowledged.has(id)) {
          marks.push({ steerMessageId: id, at: source.body.length })
        }
      }
    }
    if (marks.length === 0) continue
    const pieces: Array<{ text: string; after: string | null; before: string | null; final: boolean }> = []
    let from = 0
    let after: string | null = null
    for (const mark of marks) {
      // The paragraph break the stream put between two items ends this piece;
      // trailing whitespace closes nothing in Markdown, so it is not shown.
      pieces.push({ text: source.body.slice(from, mark.at).replace(/\s+$/u, ""), after, before: mark.steerMessageId, final: false })
      from = mark.at
      after = mark.steerMessageId
    }
    pieces.push({ text: source.body.slice(from), after, before: null, final: true })
    // The live run's stretch after its newest steer stays, even with no words yet: its steps go there.
    const keep = (piece: typeof pieces[number]) => piece.text.trim().length > 0 || (runLive && piece.final && piece.after !== null)
    const kept = pieces.filter(keep)
    // COR-V: a message read at the same point as the next one (its own piece has no words) is taken over by
    // the next kept piece too; each needs its own acknowledgement -- sharing the turn is not enough.
    const takenByPiece = new Map<typeof pieces[number], string[]>()
    let readTogether: string[] = []
    for (const piece of pieces) {
      const own = piece.after && acknowledged.has(piece.after) ? [piece.after] : []
      if (!keep(piece)) {
        readTogether.push(...own)
        continue
      }
      takenByPiece.set(piece, [...readTogether, ...own])
      readTogether = []
    }
    // Nothing written after any steer: the answer stays one bubble where it is.
    if (kept.length === 0 || kept.every((piece) => piece.after === null)) continue
    const starts = kept.map((piece) => piece.after === null ? 0 : marks.find((mark) => mark.steerMessageId === piece.after)!.at)
    const steerAt = (id: string | null) => {
      const steerTurn = id ? turns[steerIndexById.get(id)!] : null
      return steerTurn && id ? { id, createdAt: steerTurn.createdAt } : null
    }
    const segments = kept.map((piece, index): T => {
      const last = index === kept.length - 1
      const steerTurn = piece.after ? turns[steerIndexById.get(piece.after)!] : null
      const window = {
        start: starts[index]!,
        end: last ? source.body.length : starts[index + 1]!,
        afterSteer: steerAt(piece.after),
        beforeSteer: last ? null : steerAt(kept[index + 1]!.after),
        takenSteerIds: takenByPiece.get(piece) ?? [],
      }
      return {
        ...turn,
        id: last ? turn.id : `${turn.id}::before:${piece.before}`,
        body: piece.text,
        createdAt: last || !steerTurn ? turn.createdAt : steerTurn.createdAt,
        liveStatus: last ? turn.liveStatus : null,
        terminalVerdict: last ? turn.terminalVerdict : null,
        steerSegment: { index, count: kept.length, runLive, open: last && runLive && piece.final, answerBody: source.body, ...window },
      }
    })
    replaced.add(ownIndex)
    if (kept[0]!.after === null) {
      let leadingIndex = ownIndex
      for (const mark of marks) leadingIndex = Math.min(leadingIndex, steerIndexById.get(mark.steerMessageId)!)
      place(before, leadingIndex, segments[0]!)
    }
    kept.forEach((piece, index) => {
      if (piece.after) place(afterSlots, steerIndexById.get(piece.after)!, segments[index]!)
    })
  }
  if (!replaced.size) return [...turns]
  const result: T[] = []
  turns.forEach((turn, index) => {
    const leading = before.get(index)
    if (leading) for (const row of leading) result.push(row)
    if (!replaced.has(index)) result.push(turn)
    // Each subsequent answer was inserted immediately after the same
    // steer, ahead of any earlier continuation at that position.
    const following = afterSlots.get(index)
    if (following) for (let i = following.length - 1; i >= 0; i--) result.push(following[i]!)
  })
  return result
}
