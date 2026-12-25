/**
 * One Continue for an interrupted run (drum 3, 22 Nov 2026). After a restart the
 * window's banner and the conversation's run card both offered Continue. The
 * banner's resumed the run on the server, but the conversation on screen never
 * followed the new run: no Stop, the card still "Run interrupted", the list
 * "Working...". The banner now asks the conversation that shows the run to make
 * the choice itself, through the card's own path, which follows the new run.
 * With no such conversation on screen, the banner keeps its own server call.
 */
export const CODEVALANCHE_RECOVERY_CONTINUE_EVENT = "codevalanche:recovery-continue"

type CodevalancheRecoveryContinueRequest = {
  readonly runId: string
  /** The conversation that shows this run takes the choice and says whether a new run started. */
  respond(outcome: Promise<boolean>): void
}

type EventTargetLike = Pick<EventTarget, "dispatchEvent">

/** Ask the conversation on screen to continue `runId`; null when none shows it. */
export function requestCodevalancheConversationRecoveryContinue(
  runId: string,
  target: EventTargetLike | null = typeof window === "undefined" ? null : window,
): Promise<boolean> | null {
  if (!target || !runId) return null
  let answer: Promise<boolean> | null = null
  const detail: CodevalancheRecoveryContinueRequest = { runId, respond: (outcome) => { answer ??= outcome } }
  target.dispatchEvent(new CustomEvent(CODEVALANCHE_RECOVERY_CONTINUE_EVENT, { detail }))
  return answer
}

/** The conversation's side: take the request only for the interrupted run it shows. */
export function answerCodevalancheRecoveryContinue(
  event: Event,
  shownInterruptedRunId: string | null,
  continueRun: (runId: string) => Promise<"did_not_start" | "outcome_unknown" | void>,
): void {
  const detail = (event as CustomEvent<CodevalancheRecoveryContinueRequest>).detail
  if (!detail || !shownInterruptedRunId || detail.runId !== shownInterruptedRunId) return
  detail.respond(continueRun(detail.runId).then((outcome) => outcome === undefined, () => false))
}

/** The other way round: a choice made on the conversation's own card has answered the banner's question too. */
const CODEVALANCHE_RECOVERY_ANSWERED_EVENT = "codevalanche:recovery-answered"

export function announceCodevalancheRecoveryAnswered(runId: string, target: EventTargetLike | null = typeof window === "undefined" ? null : window): void {
  target?.dispatchEvent(new CustomEvent(CODEVALANCHE_RECOVERY_ANSWERED_EVENT, { detail: runId }))
}

export function onCodevalancheRecoveryAnswered(
  answered: (runId: string) => void,
  target: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const listener = (event: Event) => answered((event as CustomEvent<string>).detail)
  target.addEventListener(CODEVALANCHE_RECOVERY_ANSWERED_EVENT, listener)
  return () => target.removeEventListener(CODEVALANCHE_RECOVERY_ANSWERED_EVENT, listener)
}
