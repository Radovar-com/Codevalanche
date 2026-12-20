import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceAgentRequestMode } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { StudioChatPromptDraft } from "@/app/studio/_state/studioReducer"
import type { StudioChatComposerDraft } from "./studioComposerDraftStorage.ts"

export type AgentChatBranchLifecycleAction = {
  messageId: string
  kind: "branch"
}

export async function submitAgentChatBranchPrompt(input: {
  messageId: string
  body: string
  run: CodevalancheWorkspaceAgentLoopRun | null
  selectedWorkspaceId: string
  conversationId: string
  requestedMode: CodevalancheWorkspaceAgentRequestMode
  selectedChatModelId: string
  selectedChatModelIntelligence: StudioChatPromptDraft["reasoningEffort"]
  workspaceRevision: string
  branchCreateFailedMessage: string
  branchCreatedMessage: string
  setLifecycleAction: (action: AgentChatBranchLifecycleAction | null) => void
  setToast: (toast: { kind: "success" | "error"; message: string }) => void
  setError: (message: string | null) => void
  forkConversation: (input: {
    workspaceId: string
    conversationId: string
    sourceMessageId: string
    title: string
  }) => Promise<{ conversationId: string }>
  buildBranchTitle: (body: string) => string
  buildDraft: (input: {
    body: string
    run: CodevalancheWorkspaceAgentLoopRun | null
    selectedWorkspaceId: string
    selectedChatModelId: string
    selectedChatModelIntelligence: StudioChatPromptDraft["reasoningEffort"]
    requestedMode: CodevalancheWorkspaceAgentRequestMode
    workspaceRevision: string
  }) => StudioChatComposerDraft
  writeDraft: (workspaceId: string, conversationId: string, draft: StudioChatComposerDraft) => void
  buildConversationHref: (workspaceId: string, conversationId: string) => string
  pushConversation: (href: string) => void
  refreshConversation: () => void
}): Promise<void> {
  input.setLifecycleAction({
    messageId: input.messageId,
    kind: "branch",
  })
  input.setToast({
    kind: "success",
    message: studioT("studio.remaining.creatingBranch"),
  })
  try {
    const forked = await input.forkConversation({
      workspaceId: input.selectedWorkspaceId,
      conversationId: input.conversationId,
      sourceMessageId: input.messageId,
      title: input.buildBranchTitle(input.body),
    })
    const draft = input.buildDraft({
      body: input.body,
      run: input.run,
      selectedWorkspaceId: input.selectedWorkspaceId,
      selectedChatModelId: input.selectedChatModelId,
      selectedChatModelIntelligence: input.selectedChatModelIntelligence,
      requestedMode: input.requestedMode,
      workspaceRevision: input.workspaceRevision,
    })
    input.writeDraft(input.selectedWorkspaceId, forked.conversationId, draft)
    input.setError(null)
    input.setToast({
      kind: "success",
      message: input.branchCreatedMessage,
    })
    input.pushConversation(input.buildConversationHref(input.selectedWorkspaceId, forked.conversationId))
    input.refreshConversation()
  } catch (error) {
    const fallback = error instanceof Error ? error.message : input.branchCreateFailedMessage
    const message = localizeCodevalancheFailure(error, fallback, studioT)
    input.setError(message)
    input.setToast({
      kind: "error",
      message,
    })
  } finally {
    input.setLifecycleAction(null)
  }
}
