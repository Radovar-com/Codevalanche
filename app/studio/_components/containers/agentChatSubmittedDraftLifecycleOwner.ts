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

const fetchRestoredAdmissionReceipt = codevalancheRouteFetchWithin(CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS)

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>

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
  chatInputRef: { current: HTMLTextAreaElement | null }
  composerDraftRef: ComposerDraftPorts["composerDraftRef"]
  clearComposerReferencesForConversation: (conversationKey: string, conversationId: string) => void
  failedSendRetryMarkersRef: { current: { attach: (conversationKey: string, draftId: string) => void } }
  setSelectedChatModelReasoning: (reasoning: string | null) => void
  dispatch: (action: StudioAction) => void
}

/** Owns clearing and restoration of the submitted composer draft and its exact attachment batch. */
export function createAgentChatSubmittedDraftLifecycleHandlers(ports: SubmittedDraftLifecyclePorts) {
  const { input, getConversationChatState, dispatchChatActionForConversation, activeConversationKeyRef,
    patchActiveComposerDraft, patchStoredComposerDraft, chatInputRef, composerDraftRef,
    clearComposerReferencesForConversation, failedSendRetryMarkersRef, setSelectedChatModelReasoning, dispatch } = ports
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
    if (activeConversationKeyRef.current === runContext.conversationKey) {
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
  }
  function clearSubmittedComposerDraft(
    draft: StudioChatRunPromptDraft,
    runContext: StudioAgentRunContext,
    ownership: { isContentCurrent: () => boolean; originatesFromQueueDrain?: boolean; phase?: Parameters<import("./agentChatDesktopProtocolRunLifecycle").RunAgentChatDesktopProtocolLifecycleInput["clearSubmittedComposerDraft"]>[2] },
  ) {
    if (runContext.preservedDraftConversationId === runContext.conversationId) return
    const isRendered = activeConversationKeyRef.current === runContext.conversationKey
      && input.conversationId === runContext.conversationId
    const scope = [input.composerDraftStorageSubject, runContext.workspaceId, runContext.conversationId] as const
    const storedDraft = (isRendered ? composerDraftRef.current : null) ?? readResolvedSubmittedComposerDraft(
      ...scope, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    )
    const currentBody = (isRendered ? chatInputRef.current?.value : undefined) ?? storedDraft?.body ?? ""
    const submittedBody = readAgentChatDraftDisplayBody(draft)
    const materialized = !isRendered && !!runContext.presentationConversationKey
    const targetCurrent = !materialized || ports.isMaterializedContentCurrent(runContext.conversationId, storedDraft?.contentIntent)
    if (ownership.phase === "before-admission") {
      if (!targetCurrent || ownership.originatesFromQueueDrain || !ownership.isContentCurrent() || !storedDraft
        || (currentBody.trim() !== submittedBody.trim() && !(currentBody === "" && runContext.presentationConversationKey))) return
      const pending = {
        ...storedDraft,
        body: currentBody || submittedBody,
        pendingAdmissionReceipt: true as const,
        pendingAdmissionKey: draft.id,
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
    const ownsCheckpoint = materialized && ownership.phase === "admitted" &&
      activeConversationKeyRef.current === runContext.presentationConversationKey && runContext.workspaceId === input.selectedWorkspace.id &&
      storedDraft?.pendingAdmissionReceipt === true && storedDraft.pendingAdmissionCreatedAt === draft.createdAt &&
      storedDraft.id === composerDraftRef.current?.id && storedDraft.body === submittedBody &&
      !storedDraft.attachments.length && !storedDraft.references?.length && !draft.attachments.length
    const cleared = clearAgentChatSubmittedComposerDraft({
      submittedBody,
      currentBody,
      isContentCurrent: targetCurrent && (ownership.isContentCurrent() || ownsCheckpoint) && storedDraft?.pendingAdmissionKey === draft.id,
      originatesFromQueueDrain: ownership.originatesFromQueueDrain,
      runContext,
      activeConversationKey: activeConversationKeyRef.current,
      renderedConversationId: input.conversationId,
      clearActiveInput: () => {
        if (chatInputRef.current) chatInputRef.current.value = ""
      },
      patchActiveComposerDraft,
      patchStoredComposerDraft,
    })
    if (cleared) {
      dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPrompt", prompt: "" })
      clearComposerReferencesForConversation(runContext.conversationKey, runContext.conversationId)
    }
    releaseSubmittedAttachmentsFromSavedDraft(draft, runContext)
  }
  // Whatever happened to the words, the admitted files are the run's now: the
  // SAVED draft lets go of them (see `releaseAgentChatSubmittedAttachments`).
  function releaseSubmittedAttachmentsFromSavedDraft(draft: StudioChatRunPromptDraft, runContext: StudioAgentRunContext) {
    if (draft.attachments.length === 0) return
    if (activeConversationKeyRef.current === runContext.conversationKey && input.conversationId === runContext.conversationId) {
      const released = releaseAgentChatSubmittedAttachments(composerDraftRef.current?.attachments, draft.attachments)
      if (released) patchActiveComposerDraft({ attachments: released })
      return
    }
    const storedDraft = readResolvedSubmittedComposerDraft(input.composerDraftStorageSubject, runContext.workspaceId,
      runContext.conversationId, buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
    const released = releaseAgentChatSubmittedAttachments(storedDraft?.attachments, draft.attachments)
    if (released) patchStoredComposerDraft(runContext.conversationId, { attachments: released })
  }
  function restoreSubmittedDraftToComposer(draft: StudioChatRunPromptDraft, runContext: StudioAgentRunContext, retryAdmittedRunId?: string) {
    if (runContext.preservedDraftConversationId === runContext.conversationId) return
    const restoreDecision = buildAgentChatSubmittedDraftRestoreDecision({
      draft,
      runContext,
      activeConversationKey: activeConversationKeyRef.current,
      renderedConversationId: input.conversationId,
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
            ? chatInputRef.current?.value ?? currentComposer?.body ?? currentChat.agentPrompt
            : currentComposer?.body ?? currentChat.agentPrompt,
          pendingAdmissionKey: currentComposer?.pendingAdmissionKey,
          attachmentBatchId: currentComposer?.attachmentBatchId ?? currentChat.attachmentBatchId,
          attachments: currentComposer?.attachments ?? currentChat.pendingChatAttachments,
        },
      },
    })
    if (failureLifecycle.kind === "preserve-current") return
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
  return { clearSubmittedLocalChatAttachments, clearSubmittedComposerDraft, restoreSubmittedDraftToComposer, reconcileRestoredComposerAdmission }
}
