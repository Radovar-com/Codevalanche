import {
  clearStoredComposerRunDraftState, writeStoredComposerRunDraftState,
  type StudioChatComposerRunDraft, type StudioComposerDraftStorageSubject,
} from "./studioComposerDraftStorage.ts"
import { saveStudioWorkspaceComposerDraft, toStudioUiComposerDraft } from "./studioDurableUiStateClient.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"

/** Fresh-task cleanup belongs to the renderer continuity layer, not storage. */
export function clearStudioComposerDraftState(subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string) {
  clearStoredComposerRunDraftState(subject, workspaceId, conversationId)
  saveStudioWorkspaceComposerDraft({ workspaceId, conversationId, draft: null, debounceMs: 0 })
}

/** A materialized conversation receives both copies of its remaining context. */
export function writeStudioComposerDraftStateDurably(subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string, draft: StudioChatComposerRunDraft) {
  writeStoredComposerRunDraftState(subject, workspaceId, conversationId, draft)
  saveStudioWorkspaceComposerDraft({ workspaceId, conversationId, draft: toStudioUiComposerDraft({ ...draft, modelChoice: isCodevalancheAgentDefaultRunChoice(draft.modelChoice) ? draft.modelChoice : undefined }) })
}
