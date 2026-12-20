/**
 * THE RUN-OWNER CANCEL RACE (#53 follow-up, 11 Oct 2026).
 *
 * #53 made a harness keep a finished answer when Stop lands after it: the
 * provider ends what is left (a kept child keeps its work; any other child's
 * tree is ended) and returns the answer as a success. But the cancel route
 * journals `run.cancel.requested` right after its abort, while the provider is
 * still ending the tree or writing its post-answer steps, and the run owner
 * then closed the run `cancelled` the moment the successful tool resolved:
 * the answer the person had already read was filed as a stopped turn. Seen as
 * a race on every route, wide on the ones that end a process tree first.
 *
 * The provider says, in the same tick as the person's abort, that its answer
 * was already complete. The person's Stop record then carries it, and the run
 * owner does not turn that Stop into a cancellation while the harness tool is
 * still settling: the run finishes with its answer, as the terminal shows it.
 * A Stop that found the turn still working is a cancel exactly as before.
 * Process-wide on purpose (Next can load this module twice); bounded like the
 * Stop record itself.
 */

const ANSWERED_AT_STOP_LIMIT = 64

type AnsweredAtStopCell = typeof globalThis & { __codevalancheAgentRunsAnsweredAtStop?: Set<string> }

function answeredAtStop(): Set<string> {
  return (globalThis as AnsweredAtStopCell).__codevalancheAgentRunsAnsweredAtStop ??= new Set()
}

/** The harness of `runId` had its complete answer when the person's Stop reached it. */
function noteCodevalancheAgentRunAnsweredAtStop(runId: string): void {
  const id = runId.trim()
  if (!id) return
  const runs = answeredAtStop()
  runs.delete(id)
  runs.add(id)
  while (runs.size > ANSWERED_AT_STOP_LIMIT) {
    const oldest = runs.values().next().value
    if (oldest === undefined) break
    runs.delete(oldest)
  }
}

/**
 * The same rule for EVERY harness (owner, 11 Oct 2026: a rule for one harness
 * is a rule for all). An adapter names its harness's own terminal answer event
 * -- Claude Code's `result`, Codex's completed `turn/completed`, Gemini CLI's
 * successful `result`, ZCode's successful `turn.completed`, the DeepSeek
 * harness's `session/prompt` answer -- and this decides, at the abort of the
 * run's Stop controller, whether that abort was the person's Stop finding the
 * answer already complete. When it was, the run owner is told in the abort's
 * own tick (above), and `answeredAtStop()` tells the adapter to keep the
 * answer: what is left of the turn ends, the answer does not.
 *
 * Decided once: at the abort, or by the first `answeredAtStop()` read after it
 * (so the order of abort listeners does not matter). A signal already aborted
 * when watched never counts: that Stop came before any answer.
 */
export function watchCodevalancheAgentRunAnsweredAtStop(input: {
  readonly runId: string
  readonly signal: AbortSignal
  readonly isStopRequested: () => boolean
  readonly hasAnswer: () => boolean
}): { readonly answeredAtStop: () => boolean } {
  let verdict: boolean | null = input.signal.aborted ? false : null
  const decide = (): boolean => {
    if (verdict === null) {
      verdict = input.isStopRequested() && input.hasAnswer()
      if (verdict) noteCodevalancheAgentRunAnsweredAtStop(input.runId)
    }
    return verdict
  }
  if (verdict === null) input.signal.addEventListener("abort", decide, { once: true })
  return { answeredAtStop: () => input.signal.aborted && decide() }
}

/**
 * #53: `signal`'s aborts, except a person's Stop (recorded before its abort
 * fires). The steps after a complete answer -- checks, continuity record, diff
 * -- run under it, so a Stop there no longer turns the answer into a cancel.
 */
export function followAbortsExceptStop(signal: AbortSignal, isStopRequested: () => boolean): AbortSignal {
  const follower = new AbortController()
  const follow = () => { if (!isStopRequested()) follower.abort(signal.reason) }
  if (signal.aborted) follow()
  else signal.addEventListener("abort", follow, { once: true })
  return follower.signal
}
