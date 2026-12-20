import { appendCodevalancheVoiceTranscriptToDraft } from "../codevalancheComposerVoiceModel.ts"

export type AgentChatDictationOwner = { token: string; workspaceId: string; conversationId: string; conversationKey: string; cancelled?: boolean; readOnlyReason?: string | null }

/** Refresh the actual owner's write authority before any late callback runs. */
export function setAgentChatDictationOwnerReadOnly(owner: AgentChatDictationOwner, reason: string | null | undefined): void {
  owner.readOnlyReason = reason ?? null
}

export function materializeAgentChatDictationOwner(owner: AgentChatDictationOwner, transfer: {
  workspaceId: string; fromConversationId: string; toConversationId: string; conversationKey: string
}) {
  if (owner.cancelled || owner.workspaceId !== transfer.workspaceId || owner.conversationId !== transfer.fromConversationId) return false
  owner.conversationId = transfer.toConversationId
  owner.conversationKey = transfer.conversationKey
  return true
}

type AgentChatDictationDraftWriters = {
  owner: AgentChatDictationOwner; activeConversationKey: string
  readPrompt: (owner: AgentChatDictationOwner) => string
  releaseSubmittedPrompt: (key: string) => void
  changeActivePrompt: (body: string) => void
  changeStoredPrompt: (owner: AgentChatDictationOwner, patch: { body: string; pendingAdmissionKey: undefined }) => void
}

/**
 * Rewrites the recording owner's draft — the one on screen, or the one stored
 * for the conversation the user left. Live dictation rewrites its own region
 * of that draft on every update (`codevalancheComposerLiveDictationDraft.ts`);
 * a finished batch dictation appends. Both reach the same draft by the same
 * owner, so a conversation switch mid-sentence cannot send words elsewhere.
 */
export function applyAgentChatDictationToOwner(input: AgentChatDictationDraftWriters & {
  compose: (draft: string) => string
}): string {
  const current = input.readPrompt(input.owner)
  if (input.owner.cancelled || input.owner.readOnlyReason) return current
  const next = input.compose(current)
  input.releaseSubmittedPrompt(input.owner.conversationKey)
  if (input.activeConversationKey === input.owner.conversationKey) input.changeActivePrompt(next)
  else input.changeStoredPrompt(input.owner, { body: next, pendingAdmissionKey: undefined })
  return next
}

export function appendAgentChatDictationToOwner(input: AgentChatDictationDraftWriters & { text: string }): string {
  return applyAgentChatDictationToOwner({ ...input, compose: (draft) => appendCodevalancheVoiceTranscriptToDraft(draft, input.text) })
}
