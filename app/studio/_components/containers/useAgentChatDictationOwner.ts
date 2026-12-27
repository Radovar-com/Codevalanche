import { useEffect, useLayoutEffect, useRef } from "react"
import type { CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { StudioAction, StudioChatState } from "../../_state/studioReducer.ts"
import {
  adaptCodevalancheChatModelOptionToPolicy,
} from "../../../../lib/desktop/codevalancheDesktopModelPickerUiBridge.ts"
import { getChatModelRequestReasoningEffort, type ChatModelIntelligenceLevel } from "../codevalancheChatModelPolicy.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import {
  CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT,
  createCodevalancheStudioNewChatRequestedHandler,
  type CodevalancheStudioNewChatDraftSnapshot,
} from "../codevalancheStudioNewChatEvent.ts"
import { buildCodevalancheWorkspaceRevisionToken } from "../../../../lib/codevalanche/workspace/workspaceRevision.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { appendAgentChatDictationToOwner, applyAgentChatDictationToOwner, setAgentChatDictationOwnerReadOnly, type AgentChatDictationOwner } from "./agentChatDictationDraftActions.ts"
import { buildAgentChatRunChoiceSelection, resolveAgentChatConfiguredInitialSelection } from "./agentChatNativeDefaultSelection.ts"
import { buildStudioChatComposerRunDraft } from "./studioComposerRunDraftModel.ts"
import { mergeRestoredComposerDraftAttachments } from "./studioComposerDraftStorage.ts"
import type { StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel.ts"
import { buildStudioChatConversationKey } from "./studioConversationChatState.ts"
import { buildAgentChatDraftConversationComposerResetActions, buildAgentChatDraftConversationKey } from "./agentChatDraftConversationMaterialization.ts"

/**
 * Moved out of AgentChatContainer (3 Dec 2026, chat split C): the dictation
 * owner of the conversation on screen, the two voice writers into its draft,
 * and the New task listener that retires that owner. Called at the same place
 * in the container, so React sees the same hooks in the same order.
 */
export function useAgentChatDictationOwner(args: {
  input: AgentChatContainerProps
  activeConversationKey: string
  activeConversationKeyRef: { current: string }
  chatInputRef: { current: HTMLTextAreaElement | null }
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  patchStoredComposerDraft: (conversationId: string, patch: { body: string; pendingAdmissionKey: undefined }) => void
  /** Read when called: the guard is declared further down the container. */
  readSubmittedPromptGuard: () => { release: (key: string) => void; handleChangeAgentPrompt: (prompt: string) => void }
  /** New task was asked for again: a send still leaving the previous one lets go of its box, which starts from `draft`. */
  openNextNewTask: (draftConversationKey: string, draft: StudioChatComposerRunDraft, left: StudioChatComposerRunDraft | null) => void
  /** What the previous New task could not take along: the box opens with it instead of empty. */
  readLeftBehindNewTaskDraft: () => StudioChatComposerRunDraft | null
  chat: StudioChatState
  selectedRunModelChoice: CodevalancheRunModelChoice | undefined
  selectedChatModelIntelligence: ChatModelIntelligenceLevel | null
  selectedEffortModel: CodevalancheChatModelOption | null
  workspaceRevisionRef: { current: string }
  dispatch: unknown
  forgetAnnotationChips: (conversationKey: string) => void
  setAttachmentFeedback: (message: null) => void
}) {
  const { input, activeConversationKey, activeConversationKeyRef, chatInputRef, getConversationChatState, dispatchChatActionForConversation,
    patchStoredComposerDraft, readSubmittedPromptGuard, openNextNewTask, readLeftBehindNewTaskDraft, chat, selectedRunModelChoice, selectedChatModelIntelligence, selectedEffortModel,
    workspaceRevisionRef, dispatch, forgetAnnotationChips, setAttachmentFeedback } = args
  const dictationEpochRef = useRef(0)
  const dictationOwnerRef = useRef<AgentChatDictationOwner>({ token: `${input.selectedWorkspace.id}:dictation:0`, workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, conversationKey: activeConversationKey })
  if (dictationOwnerRef.current.conversationKey !== activeConversationKey) {
    dictationOwnerRef.current = { token: `${input.selectedWorkspace.id}:dictation:${++dictationEpochRef.current}`, workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, conversationKey: activeConversationKey }
  }
  const dictationOwner = dictationOwnerRef.current
  setAgentChatDictationOwnerReadOnly(dictationOwner, input.readOnlyReason)
  const dictationDraftWriters = {
    readPrompt: (owner: AgentChatDictationOwner) => activeConversationKeyRef.current === owner.conversationKey ? chatInputRef.current?.value ?? getConversationChatState(owner.conversationKey).agentPrompt : getConversationChatState(owner.conversationKey).agentPrompt,
    // Read when called: the guard is declared further down this component.
    releaseSubmittedPrompt: (key: string) => readSubmittedPromptGuard().release(key),
    changeActivePrompt: (body: string) => { readSubmittedPromptGuard().handleChangeAgentPrompt(body); if (chatInputRef.current) chatInputRef.current.value = body },
    changeStoredPrompt: (owner: AgentChatDictationOwner, patch: { body: string; pendingAdmissionKey: undefined }) => { dispatchChatActionForConversation(owner.conversationKey, { type: "chat/setPrompt", prompt: patch.body }); patchStoredComposerDraft(owner.conversationId, patch) },
  }
  function handleAppendVoiceTranscript(text: string) {
    return appendAgentChatDictationToOwner({ owner: dictationOwner, text, activeConversationKey: activeConversationKeyRef.current, ...dictationDraftWriters })
  }
  // Live dictation rewrites its own region of the same owner's draft as the
  // words arrive (owner, 11 Oct 2026), by the same route as the append above.
  function handleApplyVoiceDictation(compose: (draft: string) => string) {
    return applyAgentChatDictationToOwner({ owner: dictationOwner, compose, activeConversationKey: activeConversationKeyRef.current, ...dictationDraftWriters })
  }
  const nextTaskPreference = selectedRunModelChoice ? resolveAgentChatConfiguredInitialSelection({ inventory: chat.chatConfiguredConnectionInventory,
    preference: { modelChoice: selectedRunModelChoice, reasoningEffort: selectedChatModelIntelligence } }) : null
  const newChatDraftSnapshot: CodevalancheStudioNewChatDraftSnapshot = {
    workspaceId: input.selectedWorkspace.id,
    storageSubject: {
      tenantId: input.composerDraftStorageSubject.tenantId,
      userId: input.composerDraftStorageSubject.userId,
    },
    workspaceRevision: workspaceRevisionRef.current || buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    ...(nextTaskPreference ? buildAgentChatRunChoiceSelection(nextTaskPreference.modelChoice, JSON.stringify(nextTaskPreference.modelChoice) === JSON.stringify(selectedRunModelChoice) ? chat.selectedChatModelId : undefined) : { modelId: chat.selectedChatModelId ?? "" }),
    reasoningEffort: nextTaskPreference ? nextTaskPreference.reasoningEffort as typeof selectedChatModelIntelligence : getChatModelRequestReasoningEffort(
      adaptCodevalancheChatModelOptionToPolicy(selectedEffortModel),
      selectedChatModelIntelligence,
    ) ?? null,
  }
  const latestNewChatDraftSnapshotRef = useRef(newChatDraftSnapshot)
  const openNextNewTaskRef = useRef(openNextNewTask)
  const readLeftBehindRef = useRef(readLeftBehindNewTaskDraft)
  useLayoutEffect(() => {
    latestNewChatDraftSnapshotRef.current = newChatDraftSnapshot
  })
  useLayoutEffect(() => { openNextNewTaskRef.current = openNextNewTask; readLeftBehindRef.current = readLeftBehindNewTaskDraft })
  useEffect(() => {
    const handleNewChatRequested = createCodevalancheStudioNewChatRequestedHandler({
      readLatestSnapshot: () => latestNewChatDraftSnapshotRef.current,
      persistLatestSnapshot: (snapshot, summaryDraft) => {
        dictationOwnerRef.current.cancelled = true
        dictationOwnerRef.current = { token: `${input.selectedWorkspace.id}:dictation:${++dictationEpochRef.current}`, workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, conversationKey: activeConversationKey }
        const left = summaryDraft ? null : readLeftBehindRef.current()
        const attachmentBatchId = left?.attachmentBatchId ?? buildStudioChatAttachmentBatchId()
        // On this page the box still shows its files, one still uploading included; after a restart only the saved ones are there.
        const leftFiles = left ? mergeRestoredComposerDraftAttachments({ restored: left.attachments, restoredBatchId: attachmentBatchId,
          live: getConversationChatState(buildAgentChatDraftConversationKey(snapshot.workspaceId)).pendingChatAttachments, liveBatchId: attachmentBatchId }).composer : []
        // New task's OWN slice, not the conversation on screen: the box that
        // opens next is New task's, and another conversation's draft stays its own.
        const draftConversationKey = buildAgentChatDraftConversationKey(snapshot.workspaceId)
        for (const action of buildAgentChatDraftConversationComposerResetActions({ attachmentBatchId })) {
          dispatchChatActionForConversation(draftConversationKey, action)
        }
        if (left) {
          dispatchChatActionForConversation(draftConversationKey, { type: "chat/setPrompt", prompt: left.body })
          dispatchChatActionForConversation(draftConversationKey, { type: "chat/setPendingAttachments", attachments: leftFiles })
          dispatchChatActionForConversation(draftConversationKey, { type: "chat/setComposerReferences", references: left.references ?? [] })
        }
        if (summaryDraft) dispatchChatActionForConversation(draftConversationKey, { type: "chat/setPrompt", prompt: summaryDraft })
        openNextNewTaskRef.current(draftConversationKey, buildStudioChatComposerRunDraft({
          body: summaryDraft ?? left?.body ?? "",
          attachments: leftFiles,
          attachmentBatchId,
          workspaceRevision: snapshot.workspaceRevision,
          ...(snapshot.modelChoice ? buildAgentChatRunChoiceSelection(snapshot.modelChoice, snapshot.modelId) : { modelId: snapshot.modelId! }),
          reasoningEffort: snapshot.reasoningEffort,
          mode: "chat",
        }), left)
        // H-A8: the requested project's New task loses its annotation chips and "Include pictures" too.
        forgetAnnotationChips(buildStudioChatConversationKey(snapshot.workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID))
        setAttachmentFeedback(null)
        input.setError(null)
      },
    })

    window.addEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, handleNewChatRequested)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, handleNewChatRequested)
  }, [
    dispatch,
    forgetAnnotationChips,
    input.setError,
    setAttachmentFeedback,
  ])
  return { dictationOwner, handleAppendVoiceTranscript, handleApplyVoiceDictation }
}
