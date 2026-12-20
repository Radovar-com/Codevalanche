/**
 * Per-conversation chat state model for Codevalanche Studio: conversation keys,
 * building an empty chat slice for a newly opened conversation, hydrating a
 * saved slice when switching back, and revoking attachment preview URLs when
 * a workspace's saved conversation states are discarded.
 *
 * The stateful multiplexer that uses these lives in
 * useStudioConversationChatStates; this module stays pure.
 */

import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel.ts"
import { isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { createInitialStudioChatState, type StudioChatState } from "../../_state/studioReducer.ts"

export function buildStudioChatConversationKey(workspaceId: string, conversationId: string) {
  return `${workspaceId}:${conversationId}`
}

export function createEmptyConversationChatState(
  baseChat: StudioChatState,
  storage?: { workspaceId: string; conversationId: string },
  options?: { reuseValidatedModelAuthority?: boolean },
): StudioChatState {
  const selectedBaseModel = baseChat.chatModelOptions.find(
    (model) => model.id === baseChat.selectedChatModelId,
  )
  const canReuseValidatedModelAuthority = options?.reuseValidatedModelAuthority === true &&
    baseChat.chatModelsStatus !== "loading" &&
    selectedBaseModel?.providerStatus === "ready"
  const mustInvalidateModelAuthority = options?.reuseValidatedModelAuthority === false
  const initialModelId = mustInvalidateModelAuthority
    ? ""
    : storage && isDraftWorkspaceConversationId(storage.conversationId)
      ? canReuseValidatedModelAuthority
        ? baseChat.selectedChatModelId ?? ""
        : ""
      : baseChat.selectedChatModelId ?? ""
  const chatModelOptions = mustInvalidateModelAuthority ? [] : baseChat.chatModelOptions
  const chatModelsStatus = mustInvalidateModelAuthority ? "loading" : baseChat.chatModelsStatus
  const chatModelsFallbackReason = mustInvalidateModelAuthority ? null : baseChat.chatModelsFallbackReason
  // THE MODEL AUTHORITY'S OWN EVIDENCE TRAVELS WITH ITS LIST.
  //
  // The connection verdicts and the per-provider catalog states describe THIS
  // MACHINE and the signed-in accounts, not this conversation, so resetting them
  // while carrying `chatModelOptions` over left the rows on screen with the
  // evidence that explains them missing: the composer could not say why a model
  // cannot run (audit 2026-09-11 #13) and the picker could not say which provider
  // was still loading or stale (review finding, 2026-09-12). Measured in the
  // Playwright proxy: the picker received `providerCatalogs: []` and
  // `providerConnections: []` with a full model list beside them, for a host
  // answer that carried both. They are dropped for exactly the case that retires
  // the list itself.
  const chatModelConnections = mustInvalidateModelAuthority ? [] : baseChat.chatModelConnections
  const chatProviderCatalogs = mustInvalidateModelAuthority ? [] : baseChat.chatProviderCatalogs
  const { selectedChatRunChoice: _unselectedDefault, selectedChatModelChoice: _unselectedExact, ...initial } = createInitialStudioChatState({
    attachmentBatchId: buildStudioChatAttachmentBatchId(), chatModelOptions, selectedChatModelId: initialModelId,
  })
  return {
    ...initial,
    chatModelsStatus,
    chatModelsFallbackReason,
    chatModelOptions,
    chatModelConnections,
    chatProviderCatalogs,
    ...(mustInvalidateModelAuthority ? {} : { chatConfiguredConnectionInventory: baseChat.chatConfiguredConnectionInventory }),
    selectedChatModelId: initialModelId,
    // The prompt queue is server-owned (WO-04Q): hydration comes from the
    // authority snapshot, never from localStorage.
    queuedPrompts: [],
    // The browser outbox is restored by AgentChatContainer only after its
    // auth-subject authority marker has been checked. Reading it here would
    // let the first render of a new subject hydrate the previous subject's
    // entries before effects can clear the reducer slice.
    localEntries: [],
  }
}

export function hydrateConversationChatState(savedChat: StudioChatState, baseChat: StudioChatState): StudioChatState {
  // A cleared selection can protect unsent work after a refusal. Only the
  // catalog comes from the current thread, never its account or model.
  return {
    ...savedChat,
    chatModelOptions: baseChat.chatModelOptions,
    chatModelConnections: baseChat.chatModelConnections,
    chatProviderCatalogs: baseChat.chatProviderCatalogs,
    chatModelsStatus: baseChat.chatModelsStatus,
    chatModelsReadOnlyPresentation: baseChat.chatModelsReadOnlyPresentation,
    chatModelsFallbackReason: baseChat.chatModelsFallbackReason,
    chatConfiguredConnectionInventory: baseChat.chatConfiguredConnectionInventory,
    chatModelPickerOpen: false,
    chatModelPickerView: "root",
    chatModelPickerAnchor: null,
    localEntries: savedChat.localEntries || [],
    copiedChatMessageId: null,
    showScrollToBottom: false,
  }
}

export function revokeSavedConversationChatAttachmentUrls(chatStates: Map<string, StudioChatState>) {
  for (const chatState of chatStates.values()) {
    revokeConversationChatAttachmentUrls(chatState)
  }
}

export function revokeConversationChatAttachmentUrls(chatState: StudioChatState) {
  const attachments = [
    ...chatState.pendingChatAttachments,
    ...(chatState.pendingPrompt?.attachments || []),
    ...chatState.queuedPrompts.flatMap((prompt) => prompt.attachments),
  ]
  for (const attachment of attachments) {
    if (attachment.previewUrl) {
      URL.revokeObjectURL(attachment.previewUrl)
    }
  }
}
