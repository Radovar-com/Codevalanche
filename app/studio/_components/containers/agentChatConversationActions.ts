import { mayLeaveStudioConversation } from "../codevalancheStudioLeaveConversation.ts"
import { clearStudioComposerDraftState } from "./studioComposerDraftContinuityActions.ts"
import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { buildCodevalancheWorkspaceRevisionToken } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { readCreatedConversation } from "../../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { codevalancheForkWorkspaceConversationRequest } from "@/lib/generated/contracts/workspace-routes/index.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { createCodevalancheStudioRequestError } from "../codevalancheStudioFailureMessage.ts" // #155 (b)
import type { ChatModelIntelligenceLevel } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { dispatchCodevalancheStudioNewChatRequested } from "@/app/studio/_components/codevalancheStudioNewChatEvent"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { buildStudioChatComposerDraft, writeStoredComposerDraftState, type StudioComposerDraftStorageSubject } from "./studioComposerDraftStorage"
import { buildBranchConversationTitle, buildStudioConversationHref } from "./agentChatContainerHelpers"
import { buildAgentChatBranchPromptDraft } from "./agentChatLifecycleDraft"
import { submitAgentChatBranchPrompt, type AgentChatBranchLifecycleAction } from "./agentChatBranchPrompt"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"

type ConversationActionPorts = {
  input: { selectedWorkspace: CodevalancheWorkspaceManifest; conversationId: string;
    composerDraftStorageSubject: StudioComposerDraftStorageSubject;
    setError: (message: CodevalancheStudioDisplayMessage | null) => void }
  chat: { selectedChatModelId?: string }
  selectedChatModelIntelligence: ChatModelIntelligenceLevel | null
  captureCurrentModelAuthorityTicket: () => StudioConversationChatAuthorityTicket | null
  isModelAuthorityTicketCurrent: (ticket: StudioConversationChatAuthorityTicket) => boolean
  getActiveComposerDraftWorkspaceRevision: () => string
  setChatLifecycleAction: (action: AgentChatBranchLifecycleAction | null) => void
  setStudioFeedbackToast: (toast: StudioFeedbackToastState) => void
  workspaceRevisionRef: { current: string }
  router: { push: (href: string) => void; refresh: () => void }
}

/** Owns branch handoff and explicit new-conversation navigation. */
export function createAgentChatConversationActions(ports: ConversationActionPorts) {
  const { input, chat, selectedChatModelIntelligence, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, getActiveComposerDraftWorkspaceRevision, setChatLifecycleAction,
    setStudioFeedbackToast, workspaceRevisionRef, router } = ports
  async function handleBranchChatMessage(inputMessage: {
    messageId: string
    body: string
    run: CodevalancheWorkspaceAgentLoopRun | null
  }) {
    const modelAuthorityTicket = captureCurrentModelAuthorityTicket()
    if (!modelAuthorityTicket) return
    const selectedModelId = chat.selectedChatModelId
    if (!selectedModelId) { input.setError(studioT("studio.composer.submit.chooseModelAgain")); return }
    if (!mayLeaveStudioConversation()) return
    await submitAgentChatBranchPrompt({
      ...inputMessage,
      selectedWorkspaceId: input.selectedWorkspace.id,
      conversationId: input.conversationId,
      selectedChatModelId: selectedModelId,
      selectedChatModelIntelligence,
      requestedMode: "chat",
      workspaceRevision: getActiveComposerDraftWorkspaceRevision(),
      branchCreateFailedMessage: studioT("studio.branch.createFailed"),
      branchCreatedMessage: studioT("studio.branch.created"),
      setLifecycleAction: setChatLifecycleAction,
      setToast: (toast) => {
        if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) setStudioFeedbackToast(toast)
      },
      setError: (message) => {
        if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) input.setError(message)
      },
      forkConversation: async (forkInput) => {
        const requireAuthority = () => {
          if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) {
            throw new DOMException("Model authority changed before branch materialization.", "AbortError")
          }
        }
        const { path, method } = codevalancheForkWorkspaceConversationRequest(forkInput.workspaceId, forkInput.conversationId)
        const response = await requestCodevalancheRoute(path, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: forkInput.title,
            sourceMessageId: forkInput.sourceMessageId,
          }),
        })
        requireAuthority()
        const body: unknown = await response.json().catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "native_request_timeout") throw error
          return {}
        })
        requireAuthority()
        const payload = readCreatedConversation(response.ok, body,
          { workspaceId: forkInput.workspaceId, source: forkInput.conversationId }, response.status)
        const conversationId = payload?.conversation?.id
        if (!response.ok || !conversationId) {
          throw createCodevalancheStudioRequestError(payload, studioT("studio.branch.createFailed"))
        }
        // Seed the branched conversation's composer draft with the
        // server-resolved source inheritance so the branch opens with the
        // source conversation's model and reasoning (precedence: explicit
        // selection > this seed > workspace preference > model default).
        // When the server recorded nothing, seed nothing — the workspace
        // preference fallback stays in charge.
        // A canonical choice owns the branch; its `modelId` is only the rollback mirror.
        const inheritedModelId = payload.conversation?.modelPreference ? null : payload.conversation?.modelId || null
        const inheritedReasoning = payload.conversation?.reasoningEffort ?? null
        if (inheritedModelId || inheritedReasoning) {
          writeStoredComposerDraftState(input.composerDraftStorageSubject, forkInput.workspaceId, conversationId, buildStudioChatComposerDraft({
            modelId: inheritedModelId || selectedModelId,
            reasoningEffort: inheritedReasoning,
            mode: "chat",
            body: "",
            attachments: [],
            attachmentBatchId: buildStudioChatAttachmentBatchId(),
            workspaceRevision: workspaceRevisionRef.current || buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
          }))
        }
        return { conversationId }
      },
      buildBranchTitle: buildBranchConversationTitle,
      buildDraft: buildAgentChatBranchPromptDraft,
      writeDraft: (workspaceId, conversationId, draft) => {
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return
        writeStoredComposerDraftState(
          input.composerDraftStorageSubject,
          workspaceId,
          conversationId,
          draft,
        )
      },
      buildConversationHref: buildStudioConversationHref,
      pushConversation: (href) => {
        if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) router.push(href)
      },
      refreshConversation: () => {
        if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) router.refresh()
      },
    })
  }
  async function handleCreateConversationInWorkspace(workspaceId: string, summaryDraft?: string) {
    input.setError(null)
    clearStudioComposerDraftState(
      input.composerDraftStorageSubject,
      workspaceId,
      DRAFT_WORKSPACE_CONVERSATION_ID,
    )
    dispatchCodevalancheStudioNewChatRequested(workspaceId, summaryDraft)
    const href = buildStudioConversationHref(workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID)
    router.push(href)
  }
  return { handleBranchChatMessage, handleCreateConversationInWorkspace }
}
