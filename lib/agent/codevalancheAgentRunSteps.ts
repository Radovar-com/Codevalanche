import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentRunStepFold, CodevalancheAgentRunStepsSnapshot } from "./codevalancheAgentRunStepModel.ts"
import { createCodevalancheChatStepsState } from "./codevalancheChatStepsState.ts"
import { normalizeCodevalancheChatEvent } from "./codevalancheChatEvent.ts"
export type { CodevalancheAgentRunStepKind, CodevalancheAgentRunStepStatus, CodevalancheAgentRunStepFileAction, CodevalancheAgentRunStepOutput, CodevalancheAgentRunStep, CodevalancheAgentRunStepSubagent, CodevalancheAgentRunStepReview, CodevalancheAgentRunNarration, CodevalancheAgentRunStepsSnapshot, CodevalancheAgentRunStepFold, CodevalancheAgentRunAnswerMark } from "./codevalancheAgentRunStepModel.ts"
export { CODEVALANCHE_AGENT_RUN_STEPS_FORMAT, CODEVALANCHE_AGENT_RUN_STEP_LIMITS, parseCodevalancheNativeCompactionNote } from "./codevalancheAgentRunStepModel.ts"
export { parseCodevalancheAgentRunStepsSnapshot } from "./codevalancheAgentRunStepsWire.ts"
export { isEnvironmentValueCommand } from "./codevalancheAgentRunStepOutput.ts"
export { redactCodevalancheAgentRunStepText, toProjectRelativePath } from "./codevalancheAgentRunStepText.ts"

/**
 * Steps view over the shared steps slice, gated the way the chat state owner
 * gates it: the first run id wins and only a strictly newer seq is folded.
 * It talks to the slice directly so the prompt path never loads presentation.
 */
export function createCodevalancheAgentRunStepFold(input: {
  workspaceRoot?: string | null
  /** null awaits an engine receipt. Omission supports a historical event-only journal. */
  runState?: Pick<CodevalancheAgentRunState, "status" | "finishedAt"> | null
} = {}): CodevalancheAgentRunStepFold {
  const steps = createCodevalancheChatStepsState({ workspaceRoot: input.workspaceRoot, runState: input.runState })
  let runId: string | null = null
  let lastSeq = Number.NEGATIVE_INFINITY
  return {
    accept(event) {
      const normalized = normalizeCodevalancheChatEvent(event, { readWire: true, readOutput: false, readAllEvidence: false })
      const accepted = normalized.event
      if (typeof accepted.seq !== "number" || !Number.isFinite(accepted.seq)) return false
      if ((runId !== null && accepted.runId !== runId) || accepted.seq <= lastSeq) return false
      runId ??= accepted.runId
      lastSeq = accepted.seq
      return steps.apply(normalized)
    },
    snapshot: () => steps.snapshot(),
    acceptRunState: (state) => steps.acceptRunState(state),
    get runId() { return steps.snapshot().runId },
    get stepCount() { return steps.snapshot().totalStepCount },
    get settled() { return steps.snapshot().settled },
    get version() { return steps.version },
  }
}

/** `runState`: the engine's state at the head of `events`; without it the turn stays open. */
export function foldCodevalancheAgentRunSteps(events: readonly CodevalancheAgentEvent[], input: {
  workspaceRoot?: string | null
  runState?: Pick<CodevalancheAgentRunState, "status" | "finishedAt"> | null
} = {}): CodevalancheAgentRunStepsSnapshot {
  // With the state, the page's lifecycle events are not read; it closes the turn at the snapshot.
  const fold = createCodevalancheAgentRunStepFold(input)
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) fold.accept(event)
  return fold.snapshot()
}
