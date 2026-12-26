import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"

import { DRAFT_WORKSPACE_CONVERSATION_ID, isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatState } from "@/app/studio/_state/studioReducer"
import { buildAgentChatDraftConversationComposerResetActions, buildAgentChatDraftConversationKey } from "./agentChatDraftConversationMaterialization"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import type { AgentChatFailedSendRetryMarkers } from "./agentChatFailedSendRetryMarker"
import { selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments.ts"
import type { AgentChatMaterializingDrafts, UnsentEdit } from "./agentChatMaterializingFollowUp"
import { noteLeavingComposerEdit, readPendingLeavingComposerCarry, readStudioConversationAddressFromSearch, writePendingLeavingComposerCarry } from "./agentChatLeavingComposerCarry.ts"
import { releaseAgentChatNativePermissionDraftSelections, type AgentChatNativePermissionSessionSelections } from "./agentChatNativePermissionSessionSelections"
import { openAgentChatReturnedMessages } from "./agentChatReturnedMessages.ts"
import { buildAgentChatNewTaskBoxKey, type ComposerDraftPorts } from "./agentChatSubmittedDraftLifecycleOwner"
import type { StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage.ts"

/**
 * New task's box belongs to the main chat alone. The side chat and the agent panel hear "+" too: a second
 * writer would empty the box after the main one had put a returned message back.
 */
const ownsNewTaskBox = (input: AgentChatContainerProps) => !input.sideChatModelSource && !input.preserveConversationModelChoice

/** What "+" does to New task's box while its previous message is still leaving. */
export function openAgentChatNextNewTask(ports: {
  input: AgentChatContainerProps
  materializingDraftsRef: MutableRefObject<AgentChatMaterializingDrafts>
  failedSendRetryMarkersRef: MutableRefObject<AgentChatFailedSendRetryMarkers>
  setNativePermissionSelections: Dispatch<SetStateAction<AgentChatNativePermissionSessionSelections>>
  replaceNewTaskComposerDraft: (draft: StudioChatComposerRunDraft) => void
  showReturnedDraftsInNewTask: (boxOpened?: boolean) => void
}, draftConversationKey: string, draft: StudioChatComposerRunDraft) {
  if (!ownsNewTaskBox(ports.input)) return
  // An unrestricted pick stays with the message it was made for, as when the page leaves New task.
  if (ports.materializingDraftsRef.current.detach(draftConversationKey)) ports.setNativePermissionSelections((current) =>
    releaseAgentChatNativePermissionDraftSelections(current, DRAFT_WORKSPACE_CONVERSATION_ID, ""))
  ports.failedSendRetryMarkersRef.current.take(draftConversationKey)
  ports.replaceNewTaskComposerDraft(draft)
  ports.showReturnedDraftsInNewTask(true)
}

/**
 * A message sent again from New task became a conversation, which opens now. What the person has typed or
 * attached meanwhile goes with them into its box, as words typed while a first Send is still opening do:
 * left in New task it would be out of sight, and the next "+" empties that box.
 */
export function carryAgentChatNewTaskBox(ports: Pick<ComposerDraftPorts, "composerDraftRef" | "patchActiveComposerDraft" | "writeMaterializedComposerDraft"> & {
  chatInputRef: { current: HTMLTextAreaElement | null }
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
}, transfer: { workspaceId: string; toConversationId: string }) {
  const box = ports.composerDraftRef.current
  const body = ports.chatInputRef.current?.value ?? box?.body ?? ""
  if (!box || (!body.trim() && !box.attachments.length)) return
  // The conversation has its own folder already.
  if (ports.writeMaterializedComposerDraft(transfer.workspaceId, transfer.toConversationId, { ...box, body, executionContext: undefined, pendingAdmissionKey: undefined }) === "preserved") return
  for (const action of buildAgentChatDraftConversationComposerResetActions()) ports.dispatchChatActionForConversation(buildAgentChatDraftConversationKey(transfer.workspaceId), action)
  ports.patchActiveComposerDraft({ body: "", attachments: [], references: [], pendingAdmissionKey: undefined })
}

type NewTaskBoxChat = {
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
}

/** Something changed in New task's box while its message is on its way: what is there now is the next message's. */
export function noteAgentChatNewTaskBoxEdit(ports: NewTaskBoxChat & {
  input: AgentChatContainerProps
  materializingDraftsRef: MutableRefObject<AgentChatMaterializingDrafts>
  composerDraftRef: { readonly current: StudioChatComposerRunDraft | null }
}, conversationKey: string, body: string) {
  if (ports.input.sideChatModelSource || !isDraftWorkspaceConversationId(ports.input.conversationId)) return
  if (!ports.materializingDraftsRef.current.get(conversationKey)) return
  const { pendingChatAttachments, composerReferences, pendingPrompt: first } = ports.getConversationChatState(conversationKey)
  const draft = ports.composerDraftRef.current
  ports.materializingDraftsRef.current.noteEdit(conversationKey, draft && { id: draft.id, contentIntent: draft.contentIntent, body,
    files: selectAgentChatFollowUpAttachments({ isRunning: true, pendingChatAttachments, runningPrompt: first }).map((file) => file.localId),
    references: composerReferences.filter((reference) => !first?.references?.includes(reference)) })
}

/**
 * New task's conversation is on screen: what the box held for the next message comes along, its files too.
 * A file still uploading goes on under this conversation, so its answer is written where the file is.
 */
export function moveAgentChatNewTaskBox(ports: NewTaskBoxChat & {
  takeMaterializedDraftEdit: (edit: UnsentEdit, files: StudioChatPendingAttachment[]) => "moved" | "left" | null
  adoptChatAttachments: (localIds: readonly string[]) => void
}, workspaceId: string, conversationKey: string, edit: UnsentEdit) {
  const newTaskKey = buildAgentChatDraftConversationKey(workspaceId)
  const box = ports.getConversationChatState(newTaskKey)
  const files = box.pendingChatAttachments.filter((file) => edit.files?.includes(file.localId))
  const taken = ports.takeMaterializedDraftEdit(edit, files)
  if (!taken) return
  const show = (key: string, attachments: StudioChatPendingAttachment[]) => {
    ports.dispatchChatActionForConversation(key, { type: "chat/setPendingAttachments", attachments })
    ports.dispatchChatActionForConversation(key, { type: "chat/setAttachmentBatchId", batchId: box.attachmentBatchId })
  }
  const left = taken === "left"
  show(newTaskKey, left ? files : [])
  ports.dispatchChatActionForConversation(newTaskKey, { type: "chat/setPrompt", prompt: left ? edit.body : "" })
  ports.dispatchChatActionForConversation(newTaskKey, { type: "chat/setComposerReferences", references: left ? [...edit.references ?? []] : [] })
  if (left || !files.length) return
  ports.adoptChatAttachments(files.map((file) => file.localId))
  show(conversationKey, [...ports.getConversationChatState(conversationKey).pendingChatAttachments, ...files])
}

/** Shows what came back to New task whenever its box is on screen, and tells whether this chat is still open. */
export function useAgentChatNewTaskBox(input: AgentChatContainerProps, isCurrent: boolean, showReturnedDraftsInNewTask: (boxOpened?: boolean) => void) {
  const owns = ownsNewTaskBox(input)
  const showReturnedDraftsRef = useRef(showReturnedDraftsInNewTask)
  const isChatOpenRef = useRef(true)
  useEffect(() => { isChatOpenRef.current = true; return () => { isChatOpenRef.current = false } }, [])
  useEffect(() => {
    showReturnedDraftsRef.current = showReturnedDraftsInNewTask
    if (owns && isCurrent) showReturnedDraftsInNewTask()
  })
  const box = buildAgentChatNewTaskBoxKey(input.composerDraftStorageSubject, input.selectedWorkspace.id)
  useEffect(() => owns ? openAgentChatReturnedMessages(box, () => showReturnedDraftsRef.current()) : undefined, [box, owns])
  return isChatOpenRef
}

/** Keeps words typed while another conversation is opening. An admitted New task has its own destination, independent of the address bar. */
export function noteAgentChatLeavingEdit(input: AgentChatContainerProps, admitted: boolean, bodyBefore: string, body: string) {
  // The worker panel stays beside the main chat. Its edits must leave the main chat's pending transfer untouched.
  if (input.preserveConversationModelChoice) return
  if (input.sideChatModelSource) return
  writePendingLeavingComposerCarry(noteLeavingComposerEdit({ previous: readPendingLeavingComposerCarry(),
    bound: { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId },
    // New task is shown before the address names it, so its words are never on their way elsewhere.
    address: typeof window === "undefined" || isDraftWorkspaceConversationId(input.conversationId) || admitted
      ? null : readStudioConversationAddressFromSearch(window.location.search),
    bodyBefore, body, nowMs: Date.now() }))
}
