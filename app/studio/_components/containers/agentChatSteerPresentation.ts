import type { StudioAction, StudioChatEntryAttachmentSummary, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheComposerSteerAttempt } from "@/lib/ai/codevalancheComposerFollowUpContract"
import { settleAgentChatComposerLocalSteerAttempt, type AgentChatComposerSteerAttemptsByConversation } from "./agentChatComposerSteerReceiptState"

/**
 * B13: where a steered message stands, shown on its own user entry.
 * `sending` -- it left the box and is on its way; `delivered` -- the harness
 * took it; `unconfirmed` -- nobody can say, it stays visible with Send again;
 * `withdrawn` -- it did not go to the agent (queued instead, or back in the
 * box) and its entry is taken away.
 */
type AgentChatSteerPresentationPhase = "sending" | "delivered" | "unconfirmed" | "withdrawn"

export type AgentChatSteerPresentation = {
  /** `retry` and `discard` ride an `unconfirmed` line only: Send again under the same identity, or Delete. */
  project: (attempt: CodevalancheComposerSteerAttempt, phase: AgentChatSteerPresentationPhase, retry?: () => void,
    /** The files riding it, shown on its bubble from `sending` on. */
    files?: readonly StudioChatEntryAttachmentSummary[], capturedAt?: string, discard?: () => void) => void
  /** The box of the message's own conversation, as it is now. */
  readPrompt: () => string
  /** Write that box again: the words that came back, beside anything typed there since. */
  restorePrompt: (message: string) => void
  /** Leave that box empty (only ever called while it holds exactly the sent words). */
  clearPrompt: () => void
}

/**
 * B2/B13: a steered message stands in its conversation from the moment it
 * leaves the box -- "sending…", then the harness's own receipt -- under the
 * SAME id the steer route and the outbox's acceptance give it
 * (`desktop-run-steer:<run>:<message>`), so it is never shown twice. A message
 * that did not go to the agent loses its entry. Everything is bound to the
 * conversation the message was sent from, never to whichever is open later.
 */
export function createAgentChatSteerPresentation(input: {
  conversationKey: string
  conversationId: string
  modelId: string
  activeConversationKeyRef?: { current: string }
  chatInputRef: { current: Pick<HTMLTextAreaElement, "value"> | null }
  getConversationChatState: (conversationKey: string) => Pick<StudioChatState, "agentPrompt" | "localEntries">
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  patchStoredComposerDraft: (conversationId: string, patch: { body: string; pendingAdmissionKey: undefined }) => void
  setReceipts: (update: (current: AgentChatComposerSteerAttemptsByConversation) => AgentChatComposerSteerAttemptsByConversation) => void
}): AgentChatSteerPresentation {
  const { conversationKey, conversationId } = input
  const isOpen = () => !input.activeConversationKeyRef || input.activeConversationKeyRef.current === conversationKey
  function writePrompt(prompt: string) {
    input.dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt })
    input.patchStoredComposerDraft(conversationId, { body: prompt, pendingAdmissionKey: undefined })
  }
  return {
    project(attempt, phase, retry, files, capturedAt, discard) {
      const entryId = `desktop-run-steer:${attempt.runId}:${attempt.messageId}`
      if (phase === "sending" && !input.getConversationChatState(conversationKey).localEntries.some((entry) => entry.id === entryId)) {
        // No run id on the entry, on purpose, exactly like the steer route's own
        // row and the outbox's acceptance (agentChatSteerUiRuntime projectAccepted).
        // The conversation projection joins entries by `run:<id>:user`, which is
        // the run's PROMPT: once the server copy of that prompt was read (a new
        // conversation's route mounts right after admission; switching away and
        // back reads it too), a steer carrying the run id merged INTO the prompt
        // bubble -- the steered words vanished and "It will read this at the next
        // step" / "Read by the agent" / Send again sat on the original prompt.
        // Without a server copy it still sorted as the run's prompt, above the
        // whole live answer. The run is in the id; whoever needs it reads it there
        // (readCodevalancheStudioSteeredMessageRunId).
        // RETIRED HERE: `runId: attempt.runId` on the "sending" entry.
        input.dispatchChatActionForConversation(conversationKey, { type: "chat/addLocalEntries", entries: [{
          id: entryId, role: "user", title: "You", body: attempt.message, createdAt: capturedAt ?? new Date().toISOString(),
          modelId: input.modelId, ...(files?.length ? { attachments: [...files] } : {}),
        }] })
      }
      if (phase === "withdrawn") input.dispatchChatActionForConversation(conversationKey, { type: "chat/removeLocalEntries", entryIds: [entryId] })
      input.setReceipts((current) => settleAgentChatComposerLocalSteerAttempt(current, conversationKey, attempt,
        phase === "withdrawn" || phase === "delivered" ? null
          : phase === "unconfirmed" ? { state: "unconfirmed", ...(retry ? { retry } : {}), ...(discard ? { discard } : {}) } : { state: "sending" }))
    },
    readPrompt: () => isOpen()
      ? input.chatInputRef.current?.value ?? input.getConversationChatState(conversationKey).agentPrompt
      : input.getConversationChatState(conversationKey).agentPrompt,
    restorePrompt: (message) => writePrompt(message),
    clearPrompt: () => writePrompt(""),
  }
}
