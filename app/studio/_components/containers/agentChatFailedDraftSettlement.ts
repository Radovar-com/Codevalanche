import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { AgentChatDesktopProtocolRunContext, RunAgentChatDesktopProtocolLifecycleInput } from "./agentChatDesktopProtocolRunLifecycle.ts"
import { buildAgentChatDesktopProtocolFailureCleanupIds, type AgentChatDesktopProtocolEntryIds } from "./agentChatDesktopProtocolLifecycle.ts"
import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries.ts"
import { reportAgentChatRunOutcome } from "./agentChatRunReceipts.ts"
import { buildAgentChatRefusedStartSend, keepAgentChatLostFollowUp, queueAgentChatRefusedStart } from "./agentChatLostFollowUps.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
/**
 * ui-1145 (owner, 9 Nov 2026: after "Run failed" the message showed twice, in
 * the conversation and again in the composer). A failed run the server took
 * (it has a run id) keeps its prompt in the conversation, so the composer is
 * left empty; a run that never reached the server gives its words back.
 */
export function settleAgentChatDesktopFailedDraft(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "restoreSubmittedDraftToComposer" | "clearSubmittedLocalChatAttachments" | "clearSubmittedComposerDraft">,
  draft: StudioChatRunPromptDraft,
  runContext: AgentChatDesktopProtocolRunContext,
  runId: string | null | undefined,
): void {
  if (runId?.trim()) input.clearSubmittedComposerDraft(draft, runContext)
  else giveAgentChatDraftBack(input, draft, runContext)
}

/** A message that did not start goes back into the box, or stands as its own beside newer words. */
export function giveAgentChatDraftBack(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "restoreSubmittedDraftToComposer" | "clearSubmittedLocalChatAttachments">,
  draft: StudioChatRunPromptDraft,
  runContext: AgentChatDesktopProtocolRunContext,
  holdingRunId?: string | null,
): void {
  if (input.restoreSubmittedDraftToComposer(draft, runContext) !== "kept-newer") return
  const send = buildAgentChatRefusedStartSend(draft, holdingRunId)
  // The files leave the box with their message; the box's previews of them end there.
  const attachments = send.attachments?.map((file) => ({ ...file, previewUrl: null }))
  const words = readAgentChatDraftDisplayBody(draft).trim() ? readAgentChatDraftDisplayBody(draft) : draft.body
  const kept = keepAgentChatLostFollowUp({ conversationKey: runContext.conversationKey, words, send: { ...send, attachments } })
  // Without words there is no bubble: the files stay where they are.
  if (kept) input.clearSubmittedLocalChatAttachments(draft, runContext)
}

/**
 * A start refused because the conversation is busy joins its queue. Stopped
 * meanwhile, it must not start later by itself: it goes back to the person,
 * into the box, or as its own message beside newer words.
 */
export function handOnAgentChatBusyStart(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "restoreSubmittedDraftToComposer" | "clearSubmittedLocalChatAttachments">,
  draft: StudioChatRunPromptDraft,
  runContext: AgentChatDesktopProtocolRunContext,
  stopped: boolean,
  holdingRunId?: string | null,
): boolean {
  if (!stopped) return queueAgentChatRefusedStart(runContext.conversationKey, buildAgentChatRefusedStartSend(draft, holdingRunId))
  giveAgentChatDraftBack(input, draft, runContext, holdingRunId)
  return true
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
