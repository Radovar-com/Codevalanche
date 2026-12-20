import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { AgentChatDesktopProtocolRunContext, RunAgentChatDesktopProtocolLifecycleInput } from "./agentChatDesktopProtocolRunLifecycle.ts"
import { buildAgentChatDesktopProtocolFailureCleanupIds, type AgentChatDesktopProtocolEntryIds } from "./agentChatDesktopProtocolLifecycle.ts"
import { reportAgentChatRunOutcome } from "./agentChatRunReceipts.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
/**
 * ui-1145 (owner, 9 Nov 2026: after "Run failed" the message showed twice, in
 * the conversation and again in the composer). A failed run the server took
 * (it has a run id) keeps its prompt in the conversation, so the composer is
 * left empty; a run that never reached the server gives its words back.
 */
export function settleAgentChatDesktopFailedDraft(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "restoreSubmittedDraftToComposer" | "clearSubmittedComposerDraft">,
  draft: StudioChatRunPromptDraft,
  runContext: AgentChatDesktopProtocolRunContext,
  runId: string | null | undefined,
): void {
  if (runId?.trim()) input.clearSubmittedComposerDraft(draft, runContext)
  else input.restoreSubmittedDraftToComposer(draft, runContext)
}

export async function restoreAgentChatAdmittedRetry(
  input: RunAgentChatDesktopProtocolLifecycleInput,
  draft: StudioChatRunPromptDraft,
  runContext: AgentChatDesktopProtocolRunContext,
  entryIds: AgentChatDesktopProtocolEntryIds,
  runId: string,
) {
  const transient = buildAgentChatDesktopProtocolFailureCleanupIds(entryIds)
  input.clearCheckpointLocalChatEntries(transient)
  input.removeTransientLocalChatEntries(runContext.conversationKey, transient)
  const stopWasRequested = await input.onStopRetryAdmittedSend?.({ runContext, runId })
  input.restoreSubmittedDraftToComposer(draft, runContext, runId)
  input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPendingPrompt", prompt: null })
  input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/resetRunningProgress" })
  reportAgentChatRunOutcome({ ...input, runContext, completed: false })
  if (!stopWasRequested) input.setError(studioT("studio.start.couldNotStartTask"))
}
