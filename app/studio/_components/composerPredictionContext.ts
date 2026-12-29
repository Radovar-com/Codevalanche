import { predictionFacts } from "../../../lib/ai/composerPrediction.ts"
import { readCodevalancheAgentRunStatusCapabilities, readCodevalancheAgentStudioLifecycleStatus } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { ComposerPredictionContext } from "./useComposerPrediction"

// The hook arms during a run but only requests a suggestion when it ends.
// Partial test output must not invalidate the memoized textarea on each delta.
const PENDING_FACTS = Object.freeze(predictionFacts("", false))

export function buildComposerPredictionContext(input: Pick<CodevalancheStudioChatPanelProps,
  "selectedWorkspace" | "conversationId" | "isRunningAgent" | "isSubmittingPrompt" | "desktopAgentProjection" | "latestRun" | "pendingAttachments" | "queuedPrompts" | "chatModelPickerOpen"
>, blocked: boolean): ComposerPredictionContext {
  const running = input.isRunningAgent || input.isSubmittingPrompt
  const projection = input.desktopAgentProjection
  const status = readCodevalancheAgentStudioLifecycleStatus(projection)
  const capabilities = readCodevalancheAgentRunStatusCapabilities(status)
  const audit = projection?.workspaceMutationAudit
  const changed = projection
    ? Boolean(projection.changeSet?.applyStatus === "applied" && projection.changeSet.changedPathCount)
      || Boolean(audit?.status === "captured" && audit.changedPaths.length)
    : Boolean(input.latestRun?.changedPaths?.length)
  return {
    scope: JSON.stringify([input.selectedWorkspace?.id, input.conversationId]),
    running,
    terminalKey: projection
      ? capabilities?.terminal && !capabilities.stopLanded ? projection.runId : null
      : input.latestRun?.id ?? null,
    facts: running ? PENDING_FACTS : predictionFacts(projection?.assistantMessage ?? input.latestRun?.summary ?? "", changed,
      projection ? status === "failed" : input.latestRun?.status === "failed"),
    blocked: blocked || Boolean(input.pendingAttachments?.length) || Boolean(input.queuedPrompts?.length) || input.chatModelPickerOpen,
  }
}
