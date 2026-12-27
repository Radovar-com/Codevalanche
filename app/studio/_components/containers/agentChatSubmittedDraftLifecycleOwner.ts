import { withoutCodevalancheStudioProjectFolders } from "../codevalancheStudioOwnFolderContext.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import type { StudioAction, StudioChatPromptDraft, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { readCodevalancheAgentSendReceipt } from "@/lib/agent/codevalancheAgentProtocolClient.ts"
import { CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS } from "../../../../lib/agent/codevalancheAgentSendReceiptDeadline.ts"
import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace.ts"
import { buildCodevalancheWorkspaceRevisionToken } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { buildAgentChatSubmittedAttachmentCleanup } from "./agentChatSubmittedAttachmentCleanup"
import { releaseAgentChatSubmittedAttachments } from "./agentChatFollowUpAttachments"
import { buildAgentChatSubmittedDraftRestoreDecision, clearAgentChatSubmittedComposerDraft } from "./agentChatSubmittedDraftRestore"
import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries"
import { readStoredComposerRunDraftState, writeStoredComposerRunDraftState, type StudioComposerDraftStorageSubject } from "./studioComposerDraftStorage"
import type { StudioAgentRunContext } from "./useStudioRunController"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { buildAgentChatDraftConversationKey } from "./agentChatDraftConversationMaterialization"
import { copyAgentChatDraftRunSelection } from "./agentChatDesktopProtocolRunSelection.ts"
import { captureAgentChatAttachmentSnapshot } from "./agentChatAttachmentSnapshot.ts"
import { standAgentChatFollowUpApart } from "./agentChatReturnedFollowUp.ts"
import {
  holdAgentChatReturnedMessage, isAgentChatReturnedMessageApart, isAgentChatReturnedMessageSaved, markAgentChatReturnedMessageApart, markAgentChatReturnedMessageSaved,
  readAgentChatUnsavedReturnedMessages, showAgentChatReturnedMessages, takeAgentChatReturnedMessages,
} from "./agentChatReturnedMessages.ts"

const fetchRestoredAdmissionReceipt = codevalancheRouteFetchWithin(CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS)

export const buildAgentChatNewTaskBoxKey = (subject: StudioComposerDraftStorageSubject, workspaceId: string) =>
  JSON.stringify([subject.tenantId, subject.userId, workspaceId])

export type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>

function readResolvedSubmittedComposerDraft(...args: Parameters<typeof readStoredComposerRunDraftState>) {
  const stored = readStoredComposerRunDraftState(...args)
  return stored?.kind === "resolved" ? stored.draft : null
}

type AgentChatSubmittedAttachmentBatchItem = StudioChatPromptDraft["attachments"][number]

export function resolveAgentChatSubmittedDraftFailureLifecycle<
  T extends Pick<AgentChatSubmittedAttachmentBatchItem, "localId">,
>(input: {
  submittedDraftId: string
  submittedPrompt: string
  submittedBatchId: string | null
  submittedAttachments: readonly T[]
  current: {
    prompt: string
    composer: {
      body: string
      pendingAdmissionKey?: string
      attachmentBatchId: string
      attachments: readonly T[]
    }
  }
}):
  | { kind: "restore-submitted" }
  | { kind: "preserve-current"; state: typeof input.current } {
  const submittedAttachmentIds = new Set(input.submittedAttachments.map((attachment) => attachment.localId))
  const currentAttachmentsAreSubmitted =
    input.current.composer.attachments.length === input.submittedAttachments.length &&
    input.current.composer.attachments.every((attachment) => submittedAttachmentIds.has(attachment.localId))
  const attachmentsAreStillCurrent =
    input.current.composer.attachments.length === 0 || currentAttachmentsAreSubmitted
  const textIsStillCurrent =
    [input.current.prompt, input.current.composer.body].every(
      (body) => body === "" || body === input.submittedPrompt,
    )
  const admissionIsStillCurrent =
    !input.current.composer.pendingAdmissionKey ||
    input.current.composer.pendingAdmissionKey === input.submittedDraftId
  const batchIsStillCurrent =
    !input.submittedBatchId || input.current.composer.attachmentBatchId === input.submittedBatchId

  return textIsStillCurrent && admissionIsStillCurrent &&
    batchIsStillCurrent && attachmentsAreStillCurrent
    ? { kind: "restore-submitted" }
    : { kind: "preserve-current", state: input.current }
}

export function resolveAgentChatSubmittedAttachmentBatchLifecycle<
  T extends Pick<AgentChatSubmittedAttachmentBatchItem, "localId">,
>(input: {
  outcome: "failed" | "settled"
  submittedBatchId: string
  submittedAttachments: readonly T[]
  currentBatchId: string
  currentAttachments: readonly T[]
  nextBatchId: string
}): { attachmentBatchId: string; attachments: T[] } {
  if (input.currentBatchId !== input.submittedBatchId) {
    if (input.outcome === "failed") {
      return {
        attachmentBatchId: input.currentBatchId,
        attachments: [...input.currentAttachments],
      }
    }
    const submittedLocalIds = new Set(input.submittedAttachments.map((attachment) => attachment.localId))
    return {
      attachmentBatchId: input.currentBatchId,
      attachments: input.currentAttachments.filter((attachment) => !submittedLocalIds.has(attachment.localId)),
    }
  }
  if (input.outcome === "failed") {
    const submittedLocalIds = new Set(input.submittedAttachments.map((attachment) => attachment.localId))
    return {
      attachmentBatchId: input.submittedBatchId,
      attachments: [
        ...input.submittedAttachments,
        ...input.currentAttachments.filter((attachment) => !submittedLocalIds.has(attachment.localId)),
      ],
    }
  }
  const submittedLocalIds = new Set(input.submittedAttachments.map((attachment) => attachment.localId))
  const remaining = input.currentAttachments.filter((attachment) => !submittedLocalIds.has(attachment.localId))
  // Files added while the turn ran were uploaded into ITS batch and the server
  // resolves them there; a fresh batch would orphan them from their own upload
  // (owner, 7 Oct 2026: attachments during a run). Only an emptied composer
  // starts the next batch.
  return {
    attachmentBatchId: remaining.length > 0 ? input.submittedBatchId : input.nextBatchId,
    attachments: remaining,
  }
}

type SubmittedDraftLifecyclePorts = {
  input: { selectedWorkspace: CodevalancheWorkspaceManifest; conversationId: string; composerDraftStorageSubject: StudioComposerDraftStorageSubject }
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  activeConversationKeyRef: { current: string }
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  patchStoredComposerDraft: ComposerDraftPorts["patchStoredComposerDraft"]
  isMaterializedContentCurrent: ComposerDraftPorts["isMaterializedContentCurrent"]
  isComposerDraftScopeCurrent: ComposerDraftPorts["isComposerDraftScopeCurrent"]
  chatInputRef: { current: HTMLTextAreaElement | null }
  composerDraftRef: ComposerDraftPorts["composerDraftRef"]
  clearComposerReferencesForConversation: (conversationKey: string, conversationId: string) => void
  failedSendRetryMarkersRef: { current: { attach: (conversationKey: string, draftId: string) => void } }
  setSelectedChatModelReasoning: (reasoning: string | null) => void
  dispatch: (action: StudioAction) => void
  hasSendLeavingNewTask: (draftConversationKey: string) => boolean
}

/** Owns clearing and restoration of the submitted composer draft and its exact attachment batch. */
/** What the message carried after the person's words (a GitHub task) goes with it again, and never shows as their words. */
function splitSentWords(draft: StudioChatRunPromptDraft, words: string): { sentMessage: string; githubTaskContext?: string } {
  const lead = `${words}\n\n`
  return draft.body !== words && draft.body.startsWith(lead)
    ? { sentMessage: words, githubTaskContext: draft.body.slice(lead.length) } : { sentMessage: draft.body }
}

export function createAgentChatSubmittedDraftLifecycleHandlers(ports: SubmittedDraftLifecyclePorts) {
  const { input, getConversationChatState, dispatchChatActionForConversation, activeConversationKeyRef,
    patchActiveComposerDraft, patchStoredComposerDraft, chatInputRef, composerDraftRef,
    clearComposerReferencesForConversation, failedSendRetryMarkersRef, setSelectedChatModelReasoning, dispatch } = ports
  // While the next conversation is being drawn, this one is still the active one but the draft in memory is already
  // the next one's. An answer that came then compared the message with another conversation's draft and left it
  // saved: back in this conversation, the sent words stood in the box too. From that moment only the saved draft counts.
  const drawnConversationId = () => ports.isComposerDraftScopeCurrent() ? input.conversationId : ""
  function clearSubmittedLocalChatAttachments(
    draft: StudioChatRunPromptDraft,
    runContext: StudioAgentRunContext,
  ) {
    if (draft.attachments.length === 0) return
    const submittedBatchId = draft.attachmentBatchId || draft.attachments[0]?.batchId
    if (!submittedBatchId) return
    const cleanup = buildAgentChatSubmittedAttachmentCleanup({
      attachments: draft.attachments,
      nextBatchId: buildStudioChatAttachmentBatchId(),
    })
    if (!cleanup) return
    cleanup.previewUrls.forEach((previewUrl) => {
      URL.revokeObjectURL(previewUrl)
    })
    if (runContext.preservedDraftConversationId === runContext.conversationId) return
    const currentChat = getConversationChatState(runContext.conversationKey)
    const chatCleanup = resolveAgentChatSubmittedAttachmentBatchLifecycle({
      outcome: "settled",
      submittedBatchId,
      submittedAttachments: draft.attachments,
      currentBatchId: currentChat.attachmentBatchId,
      currentAttachments: currentChat.pendingChatAttachments,
      nextBatchId: cleanup.nextBatchId,
    })
    dispatchChatActionForConversation(runContext.conversationKey, {
      type: "chat/setPendingAttachments",
      attachments: chatCleanup.attachments,
    })
    dispatchChatActionForConversation(runContext.conversationKey, {
      type: "chat/setAttachmentBatchId",
      batchId: chatCleanup.attachmentBatchId,
    })
    const onScreen = activeConversationKeyRef.current === runContext.conversationKey
    // A run sent from New task ends in New task's render: that one saves New task's draft, not this conversation's.
    if (onScreen && drawnConversationId() === runContext.conversationId) {
      patchActiveComposerDraft({
        attachments: chatCleanup.attachments,
        attachmentBatchId: chatCleanup.attachmentBatchId,
      })
      return
    }
    const storedDraft = readResolvedSubmittedComposerDraft(
      input.composerDraftStorageSubject,
      runContext.workspaceId,
      runContext.conversationId,
      buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    )
    if (!storedDraft) return
    const storedCleanup = resolveAgentChatSubmittedAttachmentBatchLifecycle({
      outcome: "settled",
      submittedBatchId,
      submittedAttachments: draft.attachments,
      currentBatchId: storedDraft.attachmentBatchId,
      currentAttachments: storedDraft.attachments,
      nextBatchId: cleanup.nextBatchId,
    })
    writeStoredComposerRunDraftState(input.composerDraftStorageSubject, runContext.workspaceId, runContext.conversationId, {
      ...storedDraft,
      attachments: storedCleanup.attachments,
      attachmentBatchId: storedCleanup.attachmentBatchId,
      updatedAt: new Date().toISOString(),
    })
    if (onScreen && input.conversationId !== runContext.conversationId && composerDraftRef.current) composerDraftRef.current = { ...composerDraftRef.current, ...chatCleanup }
  }
  function clearSubmittedComposerDraft(
    draft: StudioChatRunPromptDraft,
    runContext: StudioAgentRunContext,
    ownership: { isContentCurrent: () => boolean; originatesFromQueueDrain?: boolean; phase?: Parameters<import("./agentChatDesktopProtocolRunLifecycle").RunAgentChatDesktopProtocolLifecycleInput["clearSubmittedComposerDraft"]>[2] },
  ) {
    if (runContext.preservedDraftConversationId === runContext.conversationId) return
    const isRendered = activeConversationKeyRef.current === runContext.conversationKey
      && drawnConversationId() === runContext.conversationId
    const scope = [input.composerDraftStorageSubject, runContext.workspaceId, runContext.conversationId] as const
    const storedDraft = (isRendered ? composerDraftRef.current : null) ?? readResolvedSubmittedComposerDraft(
      ...scope, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    )
    const currentBody = (isRendered ? chatInputRef.current?.value : undefined) ?? storedDraft?.body ?? ""
    const submittedBody = readAgentChatDraftDisplayBody(draft)
    const materialized = !isRendered && !!runContext.presentationConversationKey
    const targetCurrent = !materialized || ports.isMaterializedContentCurrent(runContext.conversationId, storedDraft?.contentIntent)
    // Going to another conversation ends the caller's hold on this box, not whose words are in it: the saved
    // draft still names this message, and any edit would have taken that name off. A new conversation has its own rule below.
    const isContentCurrent = ownership.isContentCurrent() || (!materialized && storedDraft?.pendingAdmissionKey === draft.id
      && storedDraft.body.trim() === submittedBody.trim() && (currentBody === "" || currentBody.trim() === submittedBody.trim()))
    if (ownership.phase === "before-admission") {
      // Once released, the box on screen is the next message's and says nothing about this one.
      if (!targetCurrent || ownership.originatesFromQueueDrain || (!runContext.presentationReleased && !isContentCurrent) || !storedDraft
        || (currentBody.trim() !== submittedBody.trim() && !(currentBody === "" && runContext.presentationConversationKey))) return
      const pending = {
        ...storedDraft,
        body: currentBody || submittedBody,
        pendingAdmissionReceipt: true as const,
        pendingAdmissionKey: draft.id,
        copyOf: isRendered ? undefined : draft.id, // On screen the box is emptied below: what it holds next is new.
        pendingAdmissionCreatedAt: draft.createdAt,
        retryAdmittedRunId: undefined,
      }
      try {
        writeStoredComposerRunDraftState(...scope, pending)
      } catch {
        return // Keep the draft visible if the renderer cannot checkpoint it.
      }
      if (isRendered) {
        composerDraftRef.current = pending
        if (chatInputRef.current) chatInputRef.current.value = ""
        dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPrompt", prompt: "" })
        dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setComposerReferences", references: [] })
      }
      return
    }
    // The user may already be editing New task. Its version says nothing about
    // the recovery copy in the newly created thread. Only a run receipt owns it.
    // Opened before that receipt, its box shows the same copy until somebody edits it.
    const openedEarly = activeConversationKeyRef.current === runContext.conversationKey &&
      (chatInputRef.current?.value || submittedBody) === submittedBody
    const copyAlone = runContext.presentationReleased || openedEarly
    const ownsCheckpoint = materialized && ownership.phase === "admitted" &&
      (copyAlone || (activeConversationKeyRef.current === runContext.presentationConversationKey &&
        storedDraft?.id === composerDraftRef.current?.id)) && runContext.workspaceId === input.selectedWorkspace.id &&
      storedDraft?.pendingAdmissionReceipt === true && storedDraft.pendingAdmissionCreatedAt === draft.createdAt &&
      storedDraft.body === submittedBody &&
      // Left behind, that copy is this message alone, its files and references included.
      (copyAlone || (!storedDraft.attachments.length && !storedDraft.references?.length && !draft.attachments.length))
    const cleared = clearAgentChatSubmittedComposerDraft({
      submittedBody,
      currentBody,
      isContentCurrent: targetCurrent && (isContentCurrent || ownsCheckpoint) && storedDraft?.pendingAdmissionKey === draft.id,
      originatesFromQueueDrain: ownership.originatesFromQueueDrain,
      runContext,
      activeConversationKey: activeConversationKeyRef.current,
      renderedConversationId: drawnConversationId(),
      clearActiveInput: () => {
        if (chatInputRef.current) chatInputRef.current.value = ""
      },
      patchActiveComposerDraft,
      patchStoredComposerDraft,
    })
    if (cleared) {
      dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPrompt", prompt: "" })
      if (materialized && openedEarly) {
        // The render that sent it was New task's: only the saved draft is this conversation's from there, and the box takes it.
        dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setComposerReferences", references: [] })
        patchStoredComposerDraft(runContext.conversationId, { references: [] })
      } else clearComposerReferencesForConversation(runContext.conversationKey, runContext.conversationId)
    }
    releaseSubmittedAttachmentsFromSavedDraft(draft, runContext)
    if (cleared && materialized && openedEarly) {
      composerDraftRef.current = readResolvedSubmittedComposerDraft(...scope, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace)) ?? composerDraftRef.current
    }
  }
  // Whatever happened to the words, the admitted files are the run's now: the
  // SAVED draft lets go of them (see `releaseAgentChatSubmittedAttachments`).
  function releaseSubmittedAttachmentsFromSavedDraft(draft: StudioChatRunPromptDraft, runContext: StudioAgentRunContext) {
    if (draft.attachments.length === 0) return
    if (activeConversationKeyRef.current === runContext.conversationKey && drawnConversationId() === runContext.conversationId) {
      const released = releaseAgentChatSubmittedAttachments(composerDraftRef.current?.attachments, draft.attachments)
      if (released) patchActiveComposerDraft({ attachments: released })
      return
    }
    const storedDraft = readResolvedSubmittedComposerDraft(input.composerDraftStorageSubject, runContext.workspaceId,
      runContext.conversationId, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
    const released = releaseAgentChatSubmittedAttachments(storedDraft?.attachments, draft.attachments)
    if (released) patchStoredComposerDraft(runContext.conversationId, { attachments: released })
  }
  function restoreSubmittedDraftToComposer(draft: StudioChatRunPromptDraft, runContext: StudioAgentRunContext, retryAdmittedRunId?: string): "kept-newer" | void {
    if (runContext.preservedDraftConversationId === runContext.conversationId) return
    const restoreDecision = buildAgentChatSubmittedDraftRestoreDecision({
      draft: { ...draft, executionContext: withoutCodevalancheStudioProjectFolders(draft.executionContext, input.selectedWorkspace) },
      runContext,
      activeConversationKey: activeConversationKeyRef.current,
      renderedConversationId: drawnConversationId(),
    })
    const currentChat = getConversationChatState(runContext.conversationKey)
    const storedDraft = restoreDecision.composer.kind === "stored"
      ? readResolvedSubmittedComposerDraft(
          input.composerDraftStorageSubject,
          runContext.workspaceId,
          runContext.conversationId,
          buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
        )
      : null
    const currentComposer = restoreDecision.composer.kind === "active"
      ? composerDraftRef.current
      : storedDraft
    if (retryAdmittedRunId && currentComposer?.pendingAdmissionKey !== draft.id) return
    const submittedBatchId = draft.attachmentBatchId || draft.attachments[0]?.batchId || null
    const failureLifecycle = resolveAgentChatSubmittedDraftFailureLifecycle({
      submittedDraftId: draft.id,
      submittedPrompt: restoreDecision.prompt,
      submittedBatchId,
      submittedAttachments: draft.attachments,
      current: {
        prompt: currentChat.agentPrompt,
        composer: {
          body: restoreDecision.composer.kind === "active"
            // A message given back to New task a moment ago is saved, but not drawn yet.
            ? (chatInputRef.current?.value || (input.conversationId === DRAFT_WORKSPACE_CONVERSATION_ID ? currentComposer?.body : undefined))
              ?? chatInputRef.current?.value ?? currentComposer?.body ?? currentChat.agentPrompt
            : currentComposer?.body ?? currentChat.agentPrompt,
          pendingAdmissionKey: currentComposer?.pendingAdmissionKey,
          attachmentBatchId: currentComposer?.attachmentBatchId ?? currentChat.attachmentBatchId,
          attachments: currentComposer?.attachments ?? currentChat.pendingChatAttachments,
        },
      },
    })
    // The box still holds this message's own copy, edited or not. New words may begin the same: they are not that copy.
    if (failureLifecycle.kind === "preserve-current" && !retryAdmittedRunId && currentComposer?.copyOf === draft.id && restoreDecision.prompt.trim()
      && failureLifecycle.state.composer.body.trimStart().startsWith(restoreDecision.prompt.trim())) return
    if (failureLifecycle.kind === "preserve-current") {
      if (!runContext.presentationReleased || retryAdmittedRunId) return "kept-newer"
      // The person left before this message failed, so nobody holds it any more: it stands beside the
      // words now in its conversation's box, with its own files. RETIRED HERE: both joined in the box.
      const { attachments: kept } = failureLifecycle.state.composer
      if (restoreDecision.prompt.trim()) {
        standSentDraftApart(runContext.conversationKey, draft, restoreDecision.prompt)
        releaseSubmittedAttachmentsFromSavedDraft(draft, runContext)
        return
      }
      // Files alone have no bubble: a box without files takes them.
      if (kept.length || !draft.attachments.length) return
      const files = { attachments: draft.attachments, ...(submittedBatchId ? { attachmentBatchId: submittedBatchId } : {}), pendingAdmissionKey: undefined }
      if (restoreDecision.composer.kind === "active") patchActiveComposerDraft(files)
      else patchStoredComposerDraft(runContext.conversationId, files)
      return
    }
    dispatchChatActionForConversation(restoreDecision.conversationKey, {
      type: "chat/setPrompt",
      prompt: restoreDecision.prompt,
    })
    const retryPatch = retryAdmittedRunId ? { references: draft.references ?? [], retryAdmittedRunId, pendingAdmissionReceipt: undefined } : null
    if (retryPatch) {
      dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setComposerReferences", references: retryPatch.references })
    } else {
      // Ordinary failed Sends may be edited, then retried ahead of their follow-ups.
      failedSendRetryMarkersRef.current.attach(restoreDecision.conversationKey, draft.id)
    }
    const restored = submittedBatchId && draft.attachments.length > 0
      ? resolveAgentChatSubmittedAttachmentBatchLifecycle({
          outcome: "failed",
          submittedBatchId,
          submittedAttachments: draft.attachments,
          currentBatchId: currentChat.attachmentBatchId,
          currentAttachments: currentChat.pendingChatAttachments,
          nextBatchId: currentChat.attachmentBatchId,
        })
      : null
    if (restored) {
      dispatchChatActionForConversation(runContext.conversationKey, {
        type: "chat/setPendingAttachments",
        attachments: restored.attachments,
      })
      dispatchChatActionForConversation(runContext.conversationKey, {
        type: "chat/setAttachmentBatchId",
        batchId: restored.attachmentBatchId,
      })
    }
    const composerPatch = { ...restoreDecision.composer.patch, ...restored, ...retryPatch }
    if (restoreDecision.composer.kind === "active") {
      if (isCodevalancheAgentDefaultRunChoice(draft.modelChoice)) dispatch({ type: "chat/setSelectedRunModelChoice", choice: draft.modelChoice })
      else if (typeof draft.modelId === "string") dispatch({ type: "chat/setSelectedModelId", modelId: draft.modelId })
      setSelectedChatModelReasoning(draft.reasoningEffort)
      patchActiveComposerDraft({
        ...composerPatch,
      })
      return
    }
    patchStoredComposerDraft(restoreDecision.composer.conversationId, composerPatch)
  }
  /**
   * New task's message could not get a conversation, and the person had already
   * left its box. It waits until New task is on screen with no other message
   * leaving it. Until then a copy is saved, so closing the app loses nothing.
   */
  function returnDetachedDraftToNewTask(draft: StudioChatRunPromptDraft) {
    const box = buildAgentChatNewTaskBoxKey(input.composerDraftStorageSubject, input.selectedWorkspace.id)
    holdAgentChatReturnedMessage(box, draft)
    if (!showAgentChatReturnedMessages(box)) saveReturnedDrafts(box)
  }
  function saveReturnedDrafts(box: string) {
    for (const draft of readAgentChatUnsavedReturnedMessages(box)) {
      if (putReturnedDraftInNewTask(draft, false, false)) markAgentChatReturnedMessageSaved(draft)
    }
  }
  /** Shows what waits for New task's box. `boxOpened`: "+" just emptied it, and the page has not drawn that yet. */
  function showReturnedDraftsInNewTask(boxOpened = false) {
    const conversationKey = buildAgentChatDraftConversationKey(input.selectedWorkspace.id)
    if (ports.hasSendLeavingNewTask(conversationKey)) return
    const box = buildAgentChatNewTaskBoxKey(input.composerDraftStorageSubject, input.selectedWorkspace.id)
    const active = activeConversationKeyRef.current === conversationKey
    const shown = input.conversationId === DRAFT_WORKSPACE_CONVERSATION_ID
    if (!boxOpened && !(active && shown)) {
      if (!active && !shown) saveReturnedDrafts(box)
      return
    }
    for (const draft of takeAgentChatReturnedMessages(box)) {
      if (!putReturnedDraftInNewTask(draft, boxOpened, active)) holdAgentChatReturnedMessage(box, draft)
    }
  }
  /** The message stands in that conversation as its own bubble with Send again, exactly as it was sent. */
  function standSentDraftApart(conversationKey: string, draft: StudioChatRunPromptDraft, words: string) {
    standAgentChatFollowUpApart({ conversationKey, words, releaseFiles: () => {}, send: { ...splitSentWords(draft, words), reason: "run_starting", retryOf: null,
      fastModeSubmission: null, capturedAt: draft.createdAt, executionContext: draft.executionContext, nativePermission: draft.nativePermission ?? null,
      attachments: captureAgentChatAttachmentSnapshot(draft.attachments), references: draft.references ?? [] } })
  }
  /**
   * An empty box takes the message as it was sent. A box that holds other words keeps them letter for letter,
   * and the message stands beside them as its own bubble with Send again. False when it has to wait: files sent
   * without words have no bubble, and two messages' files cannot share a box.
   * RETIRED HERE: both messages' words joined in the box, where one Enter sent the two.
   */
  function putReturnedDraftInNewTask(draft: StudioChatRunPromptDraft, boxOpened: boolean, active: boolean): boolean {
    if (isAgentChatReturnedMessageApart(draft)) return true
    const conversationKey = buildAgentChatDraftConversationKey(input.selectedWorkspace.id)
    const chat = getConversationChatState(conversationKey)
    // The saved draft answers at once; the page shows an earlier return only at its next render.
    const box = active ? composerDraftRef.current : readResolvedSubmittedComposerDraft(input.composerDraftStorageSubject,
      input.selectedWorkspace.id, DRAFT_WORKSPACE_CONVERSATION_ID, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
    const typed = active && !boxOpened ? chatInputRef.current?.value : ""
    const current = typed || (box?.body ?? chat.agentPrompt)
    const words = readAgentChatDraftDisplayBody(draft)
    const boxAttachments = box?.attachments ?? chat.pendingChatAttachments
    const held = new Set(boxAttachments.map((attachment) => attachment.localId))
    // The saved copy already brought it back; the page may not show that copy yet.
    const paragraphs = (text: string) => `\n\n${text.trim().replace(/\n\n\s+/gu, "\n\n")}\n\n`
    const broughtBack = isAgentChatReturnedMessageSaved(draft) && paragraphs(current).includes(paragraphs(words))
      && draft.attachments.every((attachment) => held.has(attachment.localId))
    // Another message's files with no words: it is still being sent, and its answer empties the saved box.
    const own = new Set(draft.attachments.map((attachment) => attachment.localId))
    if (!active && !current.trim() && boxAttachments.some((attachment) => !own.has(attachment.localId))) return false
    if (!broughtBack && current.trim() && words.trim()) {
      standSentDraftApart(conversationKey, draft, words)
      markAgentChatReturnedMessageApart(draft)
      return true
    }
    const sentBatchId = draft.attachments.length > 0 ? draft.attachmentBatchId || draft.attachments[0]!.batchId : null
    if (sentBatchId && held.size > 0 && sentBatchId !== (box?.attachmentBatchId ?? chat.attachmentBatchId)) return false
    const body = broughtBack || !words.trim() ? current : words
    const attachments = [...boxAttachments, ...draft.attachments.filter((attachment) => !held.has(attachment.localId))]
    const attachmentBatchId = held.size === 0 && sentBatchId ? sentBatchId : box?.attachmentBatchId ?? chat.attachmentBatchId
    const references = [...new Set([...(box?.references ?? (box ? [] : chat.composerReferences)), ...(draft.references ?? [])])]
    dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt: body })
    dispatchChatActionForConversation(conversationKey, { type: "chat/setPendingAttachments", attachments })
    dispatchChatActionForConversation(conversationKey, { type: "chat/setAttachmentBatchId", batchId: attachmentBatchId })
    dispatchChatActionForConversation(conversationKey, { type: "chat/setComposerReferences", references })
    // A box with nothing of its own takes the message as it was sent, with its
    // model and folder. Newer words keep theirs.
    const empty = !current.trim() && held.size === 0 && !box?.references?.length && !box?.executionContext
    if (empty && active) {
      if (isCodevalancheAgentDefaultRunChoice(draft.modelChoice)) dispatch({ type: "chat/setSelectedRunModelChoice", choice: draft.modelChoice })
      else if (typeof draft.modelId === "string") dispatch({ type: "chat/setSelectedModelId", modelId: draft.modelId })
      setSelectedChatModelReasoning(draft.reasoningEffort)
    }
    patchStoredComposerDraft(DRAFT_WORKSPACE_CONVERSATION_ID, { body, attachments, attachmentBatchId, references, pendingAdmissionKey: undefined,
      ...(empty ? { ...copyAgentChatDraftRunSelection(draft), reasoningEffort: draft.reasoningEffort, executionContext: withoutCodevalancheStudioProjectFolders(draft.executionContext, input.selectedWorkspace) } : {}) })
    return true
  }
  async function reconcileRestoredComposerAdmission(signal: AbortSignal, isContentCurrent: () => boolean) {
    const pending = composerDraftRef.current
    const admissionKey = pending?.pendingAdmissionKey
    if (!admissionKey || !pending.pendingAdmissionReceipt || !isContentCurrent()) return
    const workspaceId = input.selectedWorkspace.id
    const conversationId = input.conversationId
    const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot(input.selectedWorkspace)
    if (!workspaceRoot) return
    const runId = await readCodevalancheAgentSendReceipt({
      admissionKey, workspaceId, conversationId, workspaceRoot,
    }, fetchRestoredAdmissionReceipt, signal).catch(() => null)
    if (!runId || signal.aborted || !isContentCurrent()) return
    const current = readResolvedSubmittedComposerDraft(input.composerDraftStorageSubject, workspaceId,
      conversationId, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
    if (!current?.pendingAdmissionReceipt || current.pendingAdmissionKey !== admissionKey) return
    if (chatInputRef.current) chatInputRef.current.value = ""
    const attachmentBatchId = buildStudioChatAttachmentBatchId()
    patchActiveComposerDraft({
      body: "", references: [], attachments: [], attachmentBatchId,
      pendingAdmissionKey: undefined, pendingAdmissionCreatedAt: undefined, pendingAdmissionReceipt: undefined,
    })
    dispatch({ type: "chat/setPrompt", prompt: "" })
    dispatch({ type: "chat/setComposerReferences", references: [] })
    dispatch({ type: "chat/setPendingAttachments", attachments: [] })
    dispatch({ type: "chat/setAttachmentBatchId", batchId: attachmentBatchId })
  }
  return { clearSubmittedLocalChatAttachments, clearSubmittedComposerDraft, restoreSubmittedDraftToComposer, returnDetachedDraftToNewTask, showReturnedDraftsInNewTask, reconcileRestoredComposerAdmission }
}
