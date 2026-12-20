import type { CodevalancheAgentProviderResult } from "./codevalancheAgentPlatformKernel.ts"

/** How often a turn still preparing its harness looks for the person's Stop. */
const CODEVALANCHE_AGENT_STOP_BEFORE_START_POLL_MS = 200

/**
 * Item 5 (3 Nov 2026): A STOP BEFORE THE HARNESS'S PROCESS EXISTS ENDS THE TURN AT ONCE.
 *
 * Measured (2 Nov 2026, run_a957918231e0): Stop was pressed 2.5 min after
 * `workspace_observation.done`; the turn's preparation was waiting on a step
 * that never answered and does not listen to the abort, so the run sat
 * "stopping" 4 min 40 s until the app was quit. Before the provider reports its
 * process `started` nothing has run and nothing can be lost, so the person's
 * Stop (read where the cancel route records it) answers the turn here with a
 * failure, which the run owner closes as stopped (`journalPersonStopBeforeFailure`).
 * The preparation, aborted by the same Stop, unwinds on its own; whatever it
 * reports later finds the run closed and is dropped. Once the process exists,
 * its own end decides, as before.
 */
export function endCodevalancheAgentTurnAtStopBeforeHarnessStarted(input: {
  turn: Promise<CodevalancheAgentProviderResult>
  harnessStarted: () => boolean
  runId: string | null
  readStop: ((runId: string) => unknown) | undefined
}): Promise<CodevalancheAgentProviderResult> {
  const { turn, harnessStarted, runId, readStop } = input
  if (!readStop || !runId) return turn
  return new Promise((resolve, reject) => {
    const poll = setInterval(() => {
      if (harnessStarted()) return clearInterval(poll)
      if (!readStop(runId)) return
      clearInterval(poll)
      resolve({ ok: false, error: { code: "external_agent_stopped_before_start", message: "Stopped before the AI app started." } })
    }, CODEVALANCHE_AGENT_STOP_BEFORE_START_POLL_MS)
    turn.then((result) => { clearInterval(poll); resolve(result) }, (error: unknown) => { clearInterval(poll); reject(error) })
  })
}
