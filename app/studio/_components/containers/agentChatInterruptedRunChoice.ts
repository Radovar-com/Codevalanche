import { choicePolicy } from "../../../../lib/agent/codevalancheRunCommands.generated.ts"
import { invalidRunId, recoveryPolicy } from "../../../../lib/agent/codevalancheRunRecoveryRead.ts"
import {
  requestCodevalancheAgentRunRecovery,
  type CodevalancheAgentProtocolFetch,
} from "../../../../lib/agent/codevalancheAgentProtocolClient.ts"
import {
  restoreCodevalancheAgentStudioRun,
  type CodevalancheAgentStudioRestoreResult,
} from "../../../../lib/agent/codevalancheAgentStudioClient.ts"

/**
 * H112, THE STUDIO HALF: what became of a choice on the "Run interrupted" row.
 *
 * Measured on the installed 0.2.7811 (24 Sep 2026): Verify and Continue on a
 * native run the update restart had interrupted only journaled a decision;
 * Continue then left the conversation showing "Working · 0s — Running node…"
 * with nothing running, for as long as it stayed open. The server now carries
 * each choice (`lib/desktop/codevalancheDesktopInterruptedRunChoice.ts`), and
 * this reads its answer as one of three facts the conversation acts on:
 *
 *   - `handed_off`: a NEW run in this conversation carries the choice
 *     (Continue, Repeat, a Verify that asks the agent) and has started; the
 *     interrupted run ended pointing at it. The conversation follows it.
 *   - `decided`: the choice happened on the run itself (Stop; Verify of the
 *     run's own record, whose result is now on the row).
 *   - `did_not_start`: nothing happened -- the server refused, the new run did
 *     not start in its bound, or no answer came in ours. The run is read again
 *     so the row shows it as it is, with its choices, and says the choice did
 *     not start. It never waits on nothing.
 */
export type AgentChatInterruptedRunChoiceOutcome =
  | { readonly kind: "handed_off"; readonly nextRunId: string }
  | { readonly kind: "decided" }
  | { readonly kind: "did_not_start" | "outcome_unknown"; readonly current: CodevalancheAgentStudioRestoreResult | null }

/** Longer than the server's own start bound (30 s), so its answer normally arrives first. */
const AGENT_CHAT_INTERRUPTED_RUN_CHOICE_BOUND_MS = choicePolicy.deadlines.clientAttempt.value

export async function requestAgentChatInterruptedRunChoice(input: {
  readonly runId: string
  readonly decision: "continue" | "verify" | "repeat" | "stop"
  /** The words the conversation shows for a new run's prompt, in the reader's language. */
  readonly displayPrompt?: string | null
  readonly fetchImpl: CodevalancheAgentProtocolFetch
  readonly boundMs?: number
}): Promise<AgentChatInterruptedRunChoiceOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.boundMs ?? AGENT_CHAT_INTERRUPTED_RUN_CHOICE_BOUND_MS)
  let answer: Awaited<ReturnType<typeof requestCodevalancheAgentRunRecovery>> | null = null
  try {
    let completed = false
    answer = await requestCodevalancheAgentRunRecovery({
      runId: input.runId,
      decision: input.decision,
      ...(input.displayPrompt ? { displayPrompt: input.displayPrompt } : {}),
      signal: controller.signal,
    }, async (url, init) => {
      const response = await input.fetchImpl(url, init)
      completed = !("status" in response) || response.status === undefined || response.status === recoveryPolicy.values.successStatus
      return response
    })
    const handoff = answer.state?.recovery?.handoffRunId
    if (controller.signal.aborted || (answer.ok && (!completed ||
        (answer.nextRunId != null && handoff != null && handoff !== answer.nextRunId) ||
        ("code" in answer && answer.code != null) || ("errorCode" in answer && answer.errorCode != null) ||
        ("decision" in answer && answer.decision !== input.decision)))) answer = null
  } catch {
    answer = null
  } finally {
    clearTimeout(timer)
  }
  const nextRunId = answer?.ok ? answer.nextRunId?.trim() || null : null
  if (nextRunId) return { kind: "handed_off", nextRunId }
  if (answer?.ok) return { kind: "decided" }
  const restored = await restoreCodevalancheAgentStudioRun({ runId: input.runId, fetchImpl: input.fetchImpl })
    .catch(() => null)
  const current = restored?.ok && restored.projection.runId !== input.runId ? null : restored
  // Carried after all (an earlier attempt that answered late): follow it.
  const carriedBy = current?.ok && current.projection.status !== "interrupted"
    ? current.projection.recovery?.handoffRunId || null
    : null
  if (typeof carriedBy === "string" && carriedBy !== input.runId && carriedBy === carriedBy.trim() && !invalidRunId(carriedBy)) {
    return { kind: "handed_off", nextRunId: carriedBy }
  }
  return { kind: answer?.error === choicePolicy.errors[1] ? "outcome_unknown" : "did_not_start", current }
}
