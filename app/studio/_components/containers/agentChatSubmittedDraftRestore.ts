import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { StudioChatComposerRunDraftPatch } from "./studioComposerRunDraftModel.ts"
import { copyAgentChatDraftRunSelection } from "./agentChatDesktopProtocolRunSelection.ts"
import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries.ts"

export {
  isSubmittedPromptResurrection,
  shouldClearSettledSubmittedPrompt,
  useAgentChatSubmittedPromptGuard,
} from "./useAgentChatSubmittedPromptGuard.ts"

export type AgentChatSubmittedDraftRestoreRunContext = {
  conversationId: string
  conversationKey: string
}

type AgentChatSubmittedComposerDraftPatch = StudioChatComposerRunDraftPatch & { body: string; pendingAdmissionKey: string | undefined }

export type AgentChatSubmittedDraftRestoreDecision = {
  conversationKey: string
  prompt: string
  composer:
    | {
        kind: "active"
        patch: AgentChatSubmittedComposerDraftPatch
      }
    | {
        kind: "stored"
        conversationId: string
        patch: AgentChatSubmittedComposerDraftPatch
      }
}

export function clearAgentChatSubmittedComposerDraft(input: {
  submittedBody: string
  currentBody: string
  isContentCurrent: boolean
  originatesFromQueueDrain?: boolean
  runContext: AgentChatSubmittedDraftRestoreRunContext
  activeConversationKey: string | null
  renderedConversationId: string
  clearActiveInput: () => void
  patchActiveComposerDraft: (patch: AgentChatSubmittedComposerDraftPatch) => void
  patchStoredComposerDraft: (
    conversationId: string,
    patch: AgentChatSubmittedComposerDraftPatch,
  ) => void
}) {
  // A queued row owns its persisted prompt, never the editor. Direct sends
  // own only the content generation they captured, including same-text edits.
  if (input.originatesFromQueueDrain || !input.isContentCurrent
    || (input.currentBody !== "" && input.currentBody.trim() !== input.submittedBody.trim())) return false
  const runIsRendered =
    input.activeConversationKey === input.runContext.conversationKey &&
    input.renderedConversationId === input.runContext.conversationId
  if (input.activeConversationKey === input.runContext.conversationKey) {
    input.clearActiveInput()
  }
  if (runIsRendered) {
    input.patchActiveComposerDraft({
      body: "",
      pendingAdmissionKey: undefined,
    })
    return true
  }
  input.patchStoredComposerDraft(input.runContext.conversationId, {
    body: "",
    pendingAdmissionKey: undefined,
  })
  return true
}

export function buildAgentChatSubmittedDraftRestoreDecision(input: {
  draft: Pick<StudioChatRunPromptDraft, "id" | "body" | "displayBody" | "modelId" | "modelChoice" | "reasoningEffort" | "mode" | "executionContext"> & Partial<Pick<StudioChatRunPromptDraft, "createdAt">>
  runContext: AgentChatSubmittedDraftRestoreRunContext
  activeConversationKey: string | null
  renderedConversationId: string
}): AgentChatSubmittedDraftRestoreDecision {
  const body = readAgentChatDraftDisplayBody(input.draft)
  const patch: AgentChatSubmittedComposerDraftPatch = {
    body,
    pendingAdmissionKey: input.draft.id,
    ...(input.draft.createdAt ? { pendingAdmissionCreatedAt: input.draft.createdAt } : {}),
    executionContext: input.draft.executionContext,
    ...copyAgentChatDraftRunSelection(input.draft),
    reasoningEffort: input.draft.reasoningEffort,
    mode: input.draft.mode,
  }
  return {
    conversationKey: input.runContext.conversationKey,
    prompt: body,
    composer:
      input.activeConversationKey === input.runContext.conversationKey &&
      input.renderedConversationId === input.runContext.conversationId
      ? { kind: "active", patch }
      : { kind: "stored", conversationId: input.runContext.conversationId, patch },
  }
}
