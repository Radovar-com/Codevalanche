"use client"

import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries.ts"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react"
import type { StudioAction, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheWorkspaceManifest, CodevalancheWorkspaceConversationReport } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { buildCodevalancheWorkspaceRevisionToken, type CodevalancheWorkspaceAgentCoordinationDecision } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "@/app/studio/_components/workspaceRevisionNoticeModel"
import { resolveCodevalancheStudioConversationModelFallback } from "@/app/studio/_components/codevalancheStudioChatPanelModel"
import { readStudioComposerReferenceSpellings } from "@/app/studio/_components/codevalancheStudioComposerReferenceModel"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { resolveStudioModelPreference } from "@/lib/codevalanche/studio/studioUiStateDocument.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import "./agentChatLostFollowUpStorage.ts"
import { normalizeStoredComposerDraftAttachment } from "./studioComposerDraftAttachmentStorage.ts"
import { readRecoveredSessionDraft } from "./studioRecoveredSessionDraft.ts"
import { isDurableDraftAlreadySent, keepUnsentDraftFiles, readQueuedAsSentEntries } from "./agentChatDurableDraftAlreadySent.ts"
import { readAgentChatSavedConversationModel } from "./agentChatSavedConversationModel.ts"
import { buildAgentChatWorkspaceRevisionTransition } from "./agentChatWorkspaceRevisionTransition"
import { resolveAgentChatWorkspaceRevisionSensitiveBaseline } from "./agentChatWorkspaceRevisionBaseline"
import { countAgentChatPendingQueuedPrompts } from "./agentChatQueueAuthorityClient"
import { useAgentChatWorkspaceRevisionPolling } from "./useAgentChatWorkspaceRevisionPolling.ts"
import { buildStudioChatComposerDraft, hasWorkspaceRevisionSensitiveDraftWork, isOlderWorkspaceRevisionObservation,
  mergeRestoredComposerDraftAttachments, normalizeStoredComposerDraftMode, normalizeStoredWorkspaceModelPreference, normalizeWorkspaceRevisionToken, readStoredAppModelPreference,
  writeStoredAppModelPreference, type StudioComposerDraftStorageSubject } from "./studioComposerDraftStorage"
import type { ChatModelIntelligenceLevel } from "../codevalancheChatModelPolicy.ts"
import type { CodevalancheModelPreference } from "../../../../lib/ai/codevalancheModelPreference.ts"
import { fetchStudioAppUiState, fetchStudioWorkspaceComposerDraft, readStudioDraftBaseRevision, flushPendingStudioDurableWrites } from "./studioDurableUiStateClient.ts"
import { readStoredComposerRunDraftState, writeStoredComposerRunDraftState } from "./studioComposerDraftStorage.ts"
import { buildStudioChatComposerRunDraft, patchStudioChatComposerRunDraft } from "./studioComposerRunDraftModel.ts"
import { buildAgentChatRunChoiceSelection, isAgentChatRestorableRunChoice, isAgentChatRunChoiceAvailable, resolveAgentChatConfiguredFallbackSelection, resolveAgentChatConfiguredInitialSelection } from "./agentChatNativeDefaultSelection.ts"
import { classifyCodevalancheModelSelection, isCodevalancheAgentDefaultRunChoice, type CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot, subscribeToCodevalancheSession, beginCodevalancheSessionBoundRequest, mayCodevalancheSessionBoundRequestPublish } from "../../../../lib/codevalanche/session/codevalancheSessionStore.ts"

import { CodevalancheModelChoiceSchema, CodevalancheRunModelChoiceSchema } from "../../../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID } from "../../../../lib/ai/codevalancheHarnessDefaultModel.ts"
import { resolveCodevalancheStudioModelSelection } from "../codevalancheStudioResolvedModelSelection.ts"

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type DraftContinuityInput = {
  selectedWorkspace: CodevalancheWorkspaceManifest
  selectedPath: string | null
  conversationId: string
  conversation: CodevalancheWorkspaceConversationReport | null
  preserveConversationModelChoice?: boolean
  composerDraftStorageSubject: StudioComposerDraftStorageSubject
}
type SharedPorts = {
  input: DraftContinuityInput
  chat: StudioChatState
  dispatch: (action: StudioAction) => void
  activeConversationKey: string
  activeConversationKeyRef: { current: string }
  modelAuthorityIdentity: string
  isActiveConversationChatStateCurrent: boolean
  workspaceRevisionRef: { current: string }
}
type RevisionPorts = Omit<SharedPorts, "dispatch"> & {
  workspaceRevisionWorkspaceIdRef: { current: string }
  latestObservedWorkspaceRevisionRef: { current: { revision: string; updatedAt: string } }
  getActiveComposerDraftWorkspaceRevision: ComposerDraftPorts["getActiveComposerDraftWorkspaceRevision"]
  getWorkspaceRevisionSensitiveBaseline: () => string
  setWorkspaceRevisionNotice: Dispatch<SetStateAction<CodevalancheStudioWorkspaceRevisionNotice | null>>
  setActiveComposerDraftWorkspaceRevision: (revision: string) => void
  raiseWorkspaceRevisionNotice: (previous: string, current: string, coordination?: Extract<CodevalancheWorkspaceAgentCoordinationDecision, { status: "stale_workspace" }> | null) => void
}

type RevisionActionsPorts = Pick<RevisionPorts, "chat" | "workspaceRevisionRef" | "latestObservedWorkspaceRevisionRef"
  | "getActiveComposerDraftWorkspaceRevision" | "setWorkspaceRevisionNotice">
  & Pick<ComposerDraftPorts, "patchActiveComposerDraft"> & {
    selectedWorkspace: DraftContinuityInput["selectedWorkspace"]
    workspaceRevisionNotice: CodevalancheStudioWorkspaceRevisionNotice | null
    refreshWorkspace: () => void
  }

export function useAgentChatWorkspaceRevisionActions(ports: RevisionActionsPorts) {
  const { chat, selectedWorkspace, workspaceRevisionRef, latestObservedWorkspaceRevisionRef,
    getActiveComposerDraftWorkspaceRevision, patchActiveComposerDraft, workspaceRevisionNotice,
    setWorkspaceRevisionNotice, refreshWorkspace } = ports
  const raiseWorkspaceRevisionNotice = useCallback<RevisionPorts["raiseWorkspaceRevisionNotice"]>((
    previousRevision, currentRevision, coordination = null,
  ) => {
    setWorkspaceRevisionNotice((existing) => {
      if (existing?.previousRevision === previousRevision && existing.currentRevision === currentRevision) {
        return { ...existing, coordination: coordination || existing.coordination }
      }
      return { detectedAt: new Date().toISOString(), previousRevision, currentRevision, coordination }
    })
  }, [setWorkspaceRevisionNotice])

  function getLatestObservedWorkspaceRevision() {
    return normalizeWorkspaceRevisionToken(latestObservedWorkspaceRevisionRef.current.revision) ||
      workspaceRevisionRef.current || buildCodevalancheWorkspaceRevisionToken(selectedWorkspace)
  }

  function getWorkspaceRevisionSensitiveBaseline() {
    return resolveAgentChatWorkspaceRevisionSensitiveBaseline({
      work: {
        agentPrompt: chat.agentPrompt,
        pendingAttachmentCount: chat.pendingChatAttachments.length,
        pendingPrompt: chat.pendingPrompt,
        queuedPrompts: chat.queuedPrompts,
      },
      activeDraftRevision: getActiveComposerDraftWorkspaceRevision(),
    })
  }

  function setActiveComposerDraftWorkspaceRevision(workspaceRevision: string) {
    const revision = normalizeWorkspaceRevisionToken(workspaceRevision)
    if (revision) patchActiveComposerDraft({ workspaceRevision: revision })
  }

  function handleRefreshWorkspaceRevisionNotice() {
    const revision = normalizeWorkspaceRevisionToken(
      workspaceRevisionNotice?.currentRevision || buildCodevalancheWorkspaceRevisionToken(selectedWorkspace),
    )
    if (revision) {
      workspaceRevisionRef.current = revision
      patchActiveComposerDraft({ workspaceRevision: revision })
    }
    setWorkspaceRevisionNotice(null)
    refreshWorkspace()
  }

  return {
    raiseWorkspaceRevisionNotice, getLatestObservedWorkspaceRevision, getWorkspaceRevisionSensitiveBaseline,
    setActiveComposerDraftWorkspaceRevision, handleRefreshWorkspaceRevisionNotice,
    handleDismissWorkspaceRevisionNotice: () => setWorkspaceRevisionNotice(null),
  }
}

/** Keeps the draft revision and passive workspace observations in one owner. */
export function useAgentChatWorkspaceRevisionContinuity(ports: RevisionPorts) {
  const { input, chat, activeConversationKey, activeConversationKeyRef, modelAuthorityIdentity,
    isActiveConversationChatStateCurrent, workspaceRevisionRef, workspaceRevisionWorkspaceIdRef,
    latestObservedWorkspaceRevisionRef, getActiveComposerDraftWorkspaceRevision, getWorkspaceRevisionSensitiveBaseline,
    setWorkspaceRevisionNotice, setActiveComposerDraftWorkspaceRevision, raiseWorkspaceRevisionNotice } = ports
  useEffect(() => {
    const currentRevision = buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace)
    const transition = buildAgentChatWorkspaceRevisionTransition({
      currentWorkspaceId: input.selectedWorkspace.id,
      observedWorkspaceId: workspaceRevisionWorkspaceIdRef.current,
      currentRevision,
      currentUpdatedAt: input.selectedWorkspace.updatedAt,
      latestObservedUpdatedAt: latestObservedWorkspaceRevisionRef.current.updatedAt,
      activeDraftWorkspaceRevision: getActiveComposerDraftWorkspaceRevision(),
      isRunningAgent: chat.isRunningAgent,
      work: {
        agentPrompt: chat.agentPrompt,
        pendingAttachmentCount: chat.pendingChatAttachments.length,
        pendingPromptCreatedAt: chat.pendingPrompt?.createdAt ?? null,
        queuedPromptCount: countAgentChatPendingQueuedPrompts(chat.queuedPrompts),
      },
    })
    if (transition.kind === "workspace_changed") {
      workspaceRevisionWorkspaceIdRef.current = input.selectedWorkspace.id
      workspaceRevisionRef.current = transition.currentRevision
      latestObservedWorkspaceRevisionRef.current = {
        revision: transition.currentRevision,
        updatedAt: transition.updatedAt,
      }
      setWorkspaceRevisionNotice(null)
      return
    }
    if (transition.kind === "ignore_older_observation") {
      return
    }
    latestObservedWorkspaceRevisionRef.current = {
      revision: transition.currentRevision,
      updatedAt: transition.updatedAt,
    }
    if (transition.kind === "clear_matching_notice") {
      setWorkspaceRevisionNotice((existing) =>
        existing?.currentRevision === transition.currentRevision ? null : existing
      )
      return
    }
    if (transition.kind === "rebase_running_agent") {
      workspaceRevisionRef.current = transition.currentRevision
      setActiveComposerDraftWorkspaceRevision(transition.currentRevision)
      setWorkspaceRevisionNotice(null)
      return
    }
    if (transition.kind === "raise_notice") {
      raiseWorkspaceRevisionNotice(transition.previousRevision, transition.currentRevision)
      return
    }
    workspaceRevisionRef.current = transition.currentRevision
    setActiveComposerDraftWorkspaceRevision(transition.currentRevision)
    setWorkspaceRevisionNotice(null)
  }, [
    input.selectedWorkspace.id,
    input.selectedWorkspace.latestCommitSha,
    input.selectedWorkspace.updatedAt,
    chat.agentPrompt,
    chat.isRunningAgent,
    chat.pendingChatAttachments.length,
    chat.pendingPrompt?.createdAt,
    chat.queuedPrompts.length,
    raiseWorkspaceRevisionNotice,
  ])
  const hasRevisionSensitiveDraft = hasWorkspaceRevisionSensitiveDraftWork({
    agentPrompt: chat.agentPrompt,
    pendingAttachmentCount: chat.pendingChatAttachments.length,
    pendingPromptCreatedAt: chat.pendingPrompt?.createdAt ?? null,
    queuedPromptCount: countAgentChatPendingQueuedPrompts(chat.queuedPrompts),
  })
  useAgentChatWorkspaceRevisionPolling({
    enabled: isActiveConversationChatStateCurrent && hasRevisionSensitiveDraft && !chat.isRunningAgent,
    scopeKey: JSON.stringify([activeConversationKey, modelAuthorityIdentity]),
    workspaceId: input.selectedWorkspace.id,
    baselineRevision: getWorkspaceRevisionSensitiveBaseline(),
    selectedPath: input.selectedPath,
    onResponse: (baselineRevision, payload) => {
      if (activeConversationKeyRef.current !== activeConversationKey) return
      if (getWorkspaceRevisionSensitiveBaseline() !== baselineRevision) return
      if (isOlderWorkspaceRevisionObservation(payload.workspaceUpdatedAt, latestObservedWorkspaceRevisionRef.current.updatedAt)) return
      latestObservedWorkspaceRevisionRef.current = {
        revision: payload.workspaceRevision,
        updatedAt: payload.workspaceUpdatedAt,
      }
      if (baselineRevision !== payload.workspaceRevision) {
        raiseWorkspaceRevisionNotice(
          baselineRevision,
          payload.workspaceRevision,
          payload.coordination?.status === "stale_workspace" ? payload.coordination : null,
        )
      }
    },
  })
}

type HydrationPorts = SharedPorts & {
  composerDraftRef: ComposerDraftPorts["composerDraftRef"]
  locallyRestoredComposerModelRef: { current: boolean }
  getComposerDraftWorkspaceRevision: ComposerDraftPorts["getComposerDraftWorkspaceRevision"]
  captureComposerDraftHydrationState: ComposerDraftPorts["captureComposerDraftHydrationState"]
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  setSelectedChatModelReasoning: (reasoning: string | null) => void
  terminalDefaultChatModelId: string | null
  /** Words typed into the previous conversation's box after the address had already moved here (agentChatLeavingComposerCarry.ts). */
  takeLeavingComposerCarry?: (openedBody: string) => string | null
}

/** Restores local and durable drafts without overwriting a newer edit or model gesture. */
export function useAgentChatComposerDraftHydration(ports: HydrationPorts) {
  const unresolvedAutomaticScope = useRef<string | null>(null)
  const { input, chat, dispatch, activeConversationKey, activeConversationKeyRef, modelAuthorityIdentity,
    isActiveConversationChatStateCurrent, workspaceRevisionRef, composerDraftRef, locallyRestoredComposerModelRef,
    getComposerDraftWorkspaceRevision, captureComposerDraftHydrationState, patchActiveComposerDraft,
    setSelectedChatModelReasoning, terminalDefaultChatModelId, takeLeavingComposerCarry } = ports
  const session = useSyncExternalStore(subscribeToCodevalancheSession, getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot)
  /**
   * A start opens with an empty cache and the person's saved model is still
   * being read. Until that answer the composer has NO model: filled in with the
   * default, a Send pressed in that moment went to another agent and account,
   * and the saved model came up 80 ms later (Windows, 23 Dec 2026). The default
   * is for a person who never chose; a failed read does not say that.
   */
  const [savedModelAnswer, setSavedModelAnswer] = useState<{ conversationKey: string; neverChosen: boolean; draftOwnsModel: boolean } | null>(null)
  const savedModelRead = savedModelAnswer?.conversationKey === activeConversationKey ? savedModelAnswer : null
  const mayOpenOnDefaultModel = savedModelRead?.neverChosen
    ?? !(session.authorized || ["restoring", "revalidating", "temporarily-unavailable"].includes(session.status))
  // The transcript as it is when the saved draft comes back, not when the read began.
  const latestConversationRef = useRef(input.conversation)
  latestConversationRef.current = input.conversation
  // Words this hook put back from the saved copy, until the person edits them.
  const durableRestoreRef = useRef<{ conversationKey: string; body: string; updatedAt: string; withFiles?: boolean } | null>(null)
  function selectCapturedChoice(choice: CodevalancheRunModelChoice, modelId?: string) {
    const selected = buildAgentChatRunChoiceSelection(choice, modelId, chat.chatModelOptions)
    if (isCodevalancheAgentDefaultRunChoice(choice)) dispatch({ type: "chat/setSelectedRunModelChoice", choice })
    else dispatch({ type: "chat/setSelectedRunModelChoice", choice, modelId: selected.modelId! })
  }
  // The composer model was only filled in (not this conversation's choice) and
  // nobody has picked a model or effort since: see the local restore below.
  const filledInModelRef = useRef<{ conversationKey: string; isModelCurrent: () => boolean } | null>(null)
  function isFilledInModel(conversationKey: string) {
    const filledIn = filledInModelRef.current
    return Boolean(filledIn && filledIn.conversationKey === conversationKey && filledIn.isModelCurrent())
  }
  function markFilledInModel(conversationKey: string) {
    filledInModelRef.current = { conversationKey, isModelCurrent: captureComposerDraftHydrationState().isModelCurrent }
  }
  function readSavedConversationModel(conversation: CodevalancheWorkspaceConversationReport | null | undefined) {
    // A resumed transcript belongs to its captured account even if discovery
    // no longer offers it. The composer checks availability separately.
    const preserve = input.preserveConversationModelChoice || conversation?.entries?.length || conversation?.entryTotal
    return readAgentChatSavedConversationModel(conversation, choice => Boolean(preserve
      && CodevalancheRunModelChoiceSchema.safeParse(choice).success
      || isAgentChatRestorableRunChoice({ choice, inventory: chat.chatConfiguredConnectionInventory,
        options: chat.chatModelOptions, connections: chat.chatModelConnections })))
  }
  /** The conversation's own saved model replaces a filled-in one, with its effort. */
  function applySavedConversationModel(saved: NonNullable<ReturnType<typeof readSavedConversationModel>>) {
    const reasoningEffort = saved.reasoningEffort as ChatModelIntelligenceLevel | null
    if (saved.kind === "choice") {
      patchActiveComposerDraft({ ...buildAgentChatRunChoiceSelection(saved.modelChoice, undefined, chat.chatModelOptions), reasoningEffort })
      selectCapturedChoice(saved.modelChoice)
    } else {
      patchActiveComposerDraft({ modelId: saved.modelId, reasoningEffort, modelChoice: undefined })
      dispatch({ type: "chat/setSelectedModelId", modelId: saved.modelId })
    }
    setSelectedChatModelReasoning(reasoningEffort)
    filledInModelRef.current = null
    pendingAppModelChoiceRef.current = null
  }
  // The app-wide last choice the durable read found while the model list could not offer it yet.
  const pendingAppModelChoiceRef = useRef<{ conversationKey: string; preference: CodevalancheModelPreference } | null>(null)
  /** The app-wide last choice over a filled-in model: still a fallback, so the conversation's own choice may replace it. */
  function applyAppModelChoice(preference: CodevalancheModelPreference, filledInConversationKey: string | null) {
    patchActiveComposerDraft({ ...buildAgentChatRunChoiceSelection(preference.modelChoice), reasoningEffort: preference.reasoningEffort as ChatModelIntelligenceLevel | null })
    selectCapturedChoice(preference.modelChoice)
    setSelectedChatModelReasoning(preference.reasoningEffort)
    pendingAppModelChoiceRef.current = null
    if (filledInConversationKey) markFilledInModel(filledInConversationKey)
  }
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent) return
    filledInModelRef.current = null
    pendingAppModelChoiceRef.current = null
    const currentRevision = buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace)
    const storedRunDraft = readStoredComposerRunDraftState(
      input.composerDraftStorageSubject,
      input.selectedWorkspace.id,
      input.conversationId,
      currentRevision,
    )
    const restoredDraft = storedRunDraft?.kind === "resolved" ? storedRunDraft.draft : null
    const unresolvedDraftHasWork = storedRunDraft && (storedRunDraft.draft.body.trim().length > 0
      || (storedRunDraft.draft.references?.length ?? 0) > 0 || storedRunDraft.draft.attachments.length > 0)
    // An EMPTY unresolved draft has no words to protect from another account,
    // so it never clears the model (draft or saved conversation alike): the
    // ordinary opening rule below picks it, down to the terminal default.
    if (storedRunDraft && storedRunDraft.kind !== "resolved" && unresolvedDraftHasWork) {
      const original = CodevalancheModelChoiceSchema.safeParse(storedRunDraft.draft.modelChoice)
      const originalId = classifyCodevalancheModelSelection(typeof storedRunDraft.draft.modelId === "string" ? storedRunDraft.draft.modelId : "")
      const previousModelId = chat.selectedChatModelId?.trim() || input.conversation?.modelId?.trim()
        || readStoredAppModelPreference()?.modelId || terminalDefaultChatModelId || ""
      const previousOption = chat.chatModelOptions.find(option => option.id === previousModelId)
      const previousChoice = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice ?? previousOption?.modelChoice
      // Historical draft metadata must not erase a valid saved choice, or
      // transfer its unsent words to another connection during fallback.
      const sameSource = storedRunDraft.kind === "legacy_unresolved" && original.success
        && original.data.modelId === CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID
        && (original.data.driverId === "codex" && original.data.harnessId === "codex"
          || original.data.driverId === "anthropic-cli" && original.data.harnessId === "claude-code"
          || original.data.driverId === "gemini" && original.data.harnessId === "gemini-cli")
        && originalId.kind === "qualified" && originalId.driverId === original.data.driverId
        && originalId.modelId === original.data.modelId
        && (original.data.harnessConnectionId === undefined || original.data.harnessConnectionId === original.data.connectionId)
        && previousChoice?.connectionId === original.data.connectionId && previousChoice.driverId === original.data.driverId
        && previousChoice.harnessId === original.data.harnessId
      const keepPrevious = sameSource && Boolean(previousChoice && (isCodevalancheAgentDefaultRunChoice(previousChoice)
        ? isAgentChatRunChoiceAvailable(previousChoice, chat.chatConfiguredConnectionInventory)
        : resolveCodevalancheStudioModelSelection({ requestedModelId: previousModelId, options: previousOption ? [previousOption] : [], connections: chat.chatModelConnections }).runnable))
      const workerChoice = input.preserveConversationModelChoice ? CodevalancheRunModelChoiceSchema.safeParse(storedRunDraft.draft.modelChoice) : null
      locallyRestoredComposerModelRef.current = !keepPrevious
      composerDraftRef.current = workerChoice?.success ? buildStudioChatComposerRunDraft({ ...storedRunDraft.draft,
        ...buildAgentChatRunChoiceSelection(workerChoice.data, undefined, chat.chatModelOptions), mode: "chat" }) : null
      dispatch({ type: "chat/setPrompt", prompt: storedRunDraft.draft.body })
      dispatch({ type: "chat/setComposerReferences", references: storedRunDraft.draft.references ?? [] })
      dispatch({ type: "chat/setAttachmentBatchId", batchId: storedRunDraft.draft.attachmentBatchId })
      dispatch({ type: "chat/setPendingAttachments", attachments: storedRunDraft.draft.attachments })
      if (workerChoice?.success) {
        selectCapturedChoice(workerChoice.data)
        setSelectedChatModelReasoning(storedRunDraft.draft.reasoningEffort as ChatModelIntelligenceLevel | null)
      } else if (!keepPrevious) dispatch({ type: "chat/setSelectedModelId", modelId: "" })
      else if (!chat.selectedChatRunChoice && chat.selectedChatModelId !== previousModelId) dispatch({ type: "chat/setSelectedModelId", modelId: previousModelId })
      return
    }
    const isDraftConversation = isDraftWorkspaceConversationId(input.conversationId)
    // Q22: ONE rule decides the opening model (see
    // resolveCodevalancheStudioConversationModelFallback). RETIRED HERE: the
    // project's saved preference as a New task's first answer, and the re-save
    // of its local cache as the app-wide "last model anywhere" on every open.
    // Never use the legacy mirror of a rejected preference.
    const savedConversationModel = readSavedConversationModel(input.conversation)
    const savedPreference = savedConversationModel?.kind === "choice" ? input.conversation?.modelPreference ?? undefined : undefined
    const conversationModelId = input.conversation?.modelPreference && !savedPreference ? "" : input.conversation?.modelId?.trim() || ""
    const conversationReasoningEffort = input.conversation?.reasoningEffort ?? null
    const conversationModelFallback = resolveCodevalancheStudioConversationModelFallback({
      isDraftConversation,
      conversationModelId,
      conversationReasoningEffort,
      lastChosenModelPreference: readStoredAppModelPreference(),
      restoredDraft: restoredDraft && !isCodevalancheAgentDefaultRunChoice(restoredDraft.modelChoice) ? restoredDraft : null,
    })
    const fallbackDraft = buildStudioChatComposerDraft({
      modelId: conversationModelFallback.modelId || (mayOpenOnDefaultModel ? terminalDefaultChatModelId : null) || "",
      reasoningEffort: conversationModelFallback.reasoningEffort,
      mode: "chat",
      body: "",
      attachments: [],
      attachmentBatchId: buildStudioChatAttachmentBatchId(),
      workspaceRevision: currentRevision,
    })
    const { modelId: openingModelId, reasoningEffort: openingReasoningEffort } = conversationModelFallback
    const capturedPreference = restoredDraft?.modelChoice ? { modelChoice: restoredDraft.modelChoice, reasoningEffort: restoredDraft.reasoningEffort } : savedPreference
    const { modelId: _fallbackModelId, modelChoice: _fallbackChoice, ...fallbackContent } = fallbackDraft
    // Old automatic fallbacks saved an empty modelId-only draft on merely opening
    // a worker. Its unbound row id is not authority over the captured assignment.
    // Keep all draft content/identity; a draft with its own bound choice still wins.
    // A draft with no model at all is not a choice either, in any pane: opening
    // a delegated agent's conversation while its turn ran saved one, and after
    // the turn the conversation reopened on "Select model" (d20 probe, 27 Nov).
    const draftHasNoModel = Boolean(restoredDraft && !restoredDraft.modelChoice && !restoredDraft.modelId?.trim())
    const repairedWorkerDraft = (input.preserveConversationModelChoice || draftHasNoModel) && restoredDraft && !restoredDraft.modelChoice && savedPreference
      ? patchStudioChatComposerRunDraft({ draft: restoredDraft, updatedAt: restoredDraft.updatedAt,
        patch: { ...buildAgentChatRunChoiceSelection(savedPreference.modelChoice, undefined, chat.chatModelOptions),
          reasoningEffort: savedPreference.reasoningEffort as ChatModelIntelligenceLevel | null } }) : null
    const openingDraft = repairedWorkerDraft ?? (capturedPreference ? restoredDraft ?? buildStudioChatComposerRunDraft({ ...fallbackContent, ...buildAgentChatRunChoiceSelection(capturedPreference.modelChoice, undefined, chat.chatModelOptions), reasoningEffort: capturedPreference.reasoningEffort as ChatModelIntelligenceLevel | null })
      : restoredDraft && conversationModelFallback.replacesRestoredDraftModel
      ? { ...restoredDraft, modelId: openingModelId, reasoningEffort: openingReasoningEffort, modelChoice: undefined }
      : restoredDraft ?? fallbackDraft)
    // The chips on screen are newer than the saved copy: on a return to a
    // conversation whose chat state still holds them, replacing them with the
    // saved copy dropped uploads in flight (owner, 9 Oct 2026). `chat` is this
    // conversation's own state here (the render boundary). A change of model
    // authority IDENTITY empties the chat state before this runs, so there
    // only the saved (uploaded) files come back.
    const restoredAttachments = mergeRestoredComposerDraftAttachments({
      restored: openingDraft.attachments,
      restoredBatchId: openingDraft.attachmentBatchId,
      live: chat.pendingChatAttachments,
      liveBatchId: chat.attachmentBatchId,
      runningTurn: chat.pendingPrompt?.attachments ?? null,
    })
    // Its own message, still leaving, already stands above the box. The saved copy stays
    // until the run is confirmed: a refused start or a restart brings the words back.
    const leaving = openingDraft.pendingAdmissionReceipt === true && !!chat.pendingPrompt
      && openingDraft.pendingAdmissionKey === chat.pendingPrompt.id
      && openingDraft.body.trim() === readAgentChatDraftDisplayBody(chat.pendingPrompt).trim()
    const activeDraft = {
      ...openingDraft,
      ...(leaving ? { copyOf: undefined } : {}), // The box is empty: what it holds next is new.
      attachments: restoredAttachments.draft,
      attachmentBatchId: restoredAttachments.attachmentBatchId,
    }
    // N43: the opening rule may drop an untouched draft's filled-in model. A
    // composer opened with none owns none, so the fallbacks below may fill it.
    const openedWithoutModel = !activeDraft.modelId?.trim() && !activeDraft.modelChoice
    locallyRestoredComposerModelRef.current = !openedWithoutModel && Boolean(restoredDraft?.modelId?.trim() || restoredDraft?.modelChoice || savedPreference)
    composerDraftRef.current = activeDraft
    // Provenance (defect D): a composer that opens with no model of its own on
    // record HERE (the local cache is empty after an unclean exit, and a saved
    // conversation's report may still be loading) gets a FILLED-IN model. For
    // a saved conversation that is the app's last choice or the terminal
    // default; for New task, the terminal default (the last choice from the
    // cache IS the person's choice there). A filled-in model is no one's
    // choice: the conversation's own saved model, or the durable app-wide last
    // choice, replaces it when it becomes readable.
    const openedOnFallback = !repairedWorkerDraft && !capturedPreference && (openedWithoutModel || !(restoredDraft?.modelId?.trim() || restoredDraft?.modelChoice))
    filledInModelRef.current = openedOnFallback && (isDraftConversation ? !conversationModelFallback.modelId : !conversationModelId)
      ? { conversationKey: activeConversationKey, isModelCurrent: captureComposerDraftHydrationState().isModelCurrent }
      : null
    workspaceRevisionRef.current = getComposerDraftWorkspaceRevision(activeDraft)
    const shownBody = leaving ? "" : activeDraft.body
    dispatch({ type: "chat/setPrompt", prompt: shownBody })
    // Switching conversations REPLACES the reference set with the incoming
    // draft's own — which for a conversation that has none is the empty set.
    // That is what stops the previous thread's quotes from riding along.
    dispatch({
      type: "chat/setComposerReferences",
      references: leaving ? [] : readStudioComposerReferenceSpellings(activeDraft),
    })
    dispatch({ type: "chat/setAttachmentBatchId", batchId: activeDraft.attachmentBatchId })
    dispatch({ type: "chat/setPendingAttachments", attachments: restoredAttachments.composer })
    if (activeDraft.modelChoice) selectCapturedChoice(activeDraft.modelChoice, activeDraft.modelId)
    else if (activeDraft.modelId) {
      dispatch({ type: "chat/setSelectedModelId", modelId: activeDraft.modelId })
    } else if (isDraftConversation || !conversationModelId) {
      // Nothing chosen yet (Q22): the carried-over or cached discovery model is
      // not a choice, so the composer's last rung decides.
      dispatch({ type: "chat/setSelectedModelId", modelId: "" })
    }
    setSelectedChatModelReasoning(activeDraft.reasoningEffort)
    writeStoredComposerRunDraftState(
      input.composerDraftStorageSubject,
      input.selectedWorkspace.id,
      input.conversationId,
      activeDraft,
    )
    // Typed in the box this conversation replaces, after the person had already
    // asked for this one: the words are theirs for HERE (audit 23 Nov 2026).
    // Saved like any edit, so the durable restore below leaves them alone.
    const carried = takeLeavingComposerCarry?.(shownBody) ?? null
    if (carried) {
      dispatch({ type: "chat/setPrompt", prompt: carried })
      patchActiveComposerDraft({ body: carried })
    }
  }, [activeConversationKey, isActiveConversationChatStateCurrent, modelAuthorityIdentity])
  // A cold catalog may name the same captured model through a legacy alias.
  // Repair only its row identity; the conversation's exact binding and words
  // remain owned by its current draft, including a newer explicit choice.
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent || activeConversationKeyRef.current !== activeConversationKey) return
    const choice = chat.selectedChatModelChoice
    if (!choice) return
    const selected = buildAgentChatRunChoiceSelection(choice, chat.selectedChatModelId, chat.chatModelOptions)
    if (!selected.modelId || selected.modelId === chat.selectedChatModelId) return
    dispatch({ type: "chat/setSelectedRunModelChoice", choice, modelId: selected.modelId })
    if (composerDraftRef.current?.modelChoice && JSON.stringify(composerDraftRef.current.modelChoice) === JSON.stringify(choice)) {
      // The same model under its catalog row id: a filled-in model stays filled in.
      const filledIn = isFilledInModel(activeConversationKey)
      patchActiveComposerDraft(selected)
      if (filledIn) markFilledInModel(activeConversationKey)
    }
  }, [activeConversationKey, isActiveConversationChatStateCurrent, modelAuthorityIdentity,
    chat.selectedChatModelId, chat.selectedChatModelChoice, chat.chatModelOptions])
  /**
   * The page died before the last words reached the project's file, but the session record has them: they go into the
   * box the restore below has just filled (or left empty), as long as nobody has touched it since. The model stays.
   */
  async function restoreLaterSessionWords(savedUpdatedAt: string | null, isCancelled: () => boolean): Promise<void> {
    const box = captureComposerDraftHydrationState()
    const place = { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId }
    const later = await readRecoveredSessionDraft({ ...place, savedUpdatedAt, savedRevision: readStudioDraftBaseRevision(place.workspaceId, place.conversationId) })
    if (!later || isCancelled() || activeConversationKeyRef.current !== activeConversationKey || !box.isContentCurrent()) return
    if (Date.parse(composerDraftRef.current?.clearedAt ?? "") >= Date.parse(later.updatedAt)) return
    if (isDurableDraftAlreadySent({ draft: later, entries: latestConversationRef.current?.entries })) return
    durableRestoreRef.current = { conversationKey: activeConversationKey, body: later.body, updatedAt: later.updatedAt, withFiles: durableRestoreRef.current?.withFiles }
    patchActiveComposerDraft({ body: later.body, references: [...later.references] })
    dispatch({ type: "chat/setPrompt", prompt: later.body })
    dispatch({ type: "chat/setComposerReferences", references: later.references })
  }
  /**
   * The durable half of the restore above.
   *
   * The effect before this one restores from `localStorage`, which is
   * synchronous and therefore right for the composer — but it is EMPTY after
   * every restart, because the shell binds a new random loopback origin per
   * boot and a browser origin owns its own storage. This asks the server for
   * the copy that survived, and applies it only where the synchronous restore
   * found nothing:
   *
   *   - text and references, only into an empty composer with no draft changes
   *     since the read began (a deliberate clear is still a change);
   *   - the saved draft's model, unless the local cache or a newer choice owns
   *     the binding; existing workspace/app fallbacks still cover absent drafts.
   *
   * A user who typed or picked in the round-trip window keeps what they did:
   * current draft values and mutation versions are checked when applying it.
   */
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent) return
    if (typeof window === "undefined") return
    if (!session.authorized || session.session?.tenantId !== input.composerDraftStorageSubject.tenantId || session.session.userId !== input.composerDraftStorageSubject.userId) return
    const sessionFence = beginCodevalancheSessionBoundRequest()
    const conversationKeyAtStart = activeConversationKey
    const workspaceId = input.selectedWorkspace.id
    const conversationId = input.conversationId
    const hydrationState = captureComposerDraftHydrationState()
    const hasLocallyRestoredModel = locallyRestoredComposerModelRef.current
    let cancelled = false

    void (async () => {
      // TWO reads, behind the boot's request budget. Restoring a saved draft
      // does not decide whether a prompt is admissible — the apply step below
      // already refuses to overwrite a composer the user has touched, which is
      // exactly the case a late answer produces — so neither of them may sit in
      // front of the permission request the submit gate is waiting for.
      // With no model on screen they DO decide it, so then they go at once.
      // Until the saved draft was read, it may hold a model of its own.
      let draftOwnsModel = true
      const readSaved = () => Promise.all([
        fetchStudioAppUiState(),
        fetchStudioWorkspaceComposerDraft({ workspaceId, conversationId }, owns => { draftOwnsModel = owns }),
      ])
      const opened = composerDraftRef.current
      const [appUiState, durableDraft] = await (opened?.modelId?.trim() || opened?.modelChoice || hasLocallyRestoredModel
        ? runAfterCodevalancheStudioBootAdmission(readSaved) : readSaved())
      if (cancelled || activeConversationKeyRef.current !== conversationKeyAtStart || !mayCodevalancheSessionBoundRequestPublish(sessionFence)) return
      setSavedModelAnswer({ conversationKey: conversationKeyAtStart,
        neverChosen: Boolean(appUiState && !appUiState.lastModelChoicePreference && !appUiState.lastModelPreference),
        draftOwnsModel })

      const restored = composerDraftRef.current
      // An edited .27 draft with an empty model could belong to either
      // Automatic connection. Only this conversation's own saved choice can
      // resolve it. Without one, keep the existing picker on its empty row.
      const askForChoice = durableDraft?.needsScopedModelChoice === true && !hasLocallyRestoredModel && hydrationState.isModelCurrent()
      if (durableDraft && hydrationState.isModelCurrent()) unresolvedAutomaticScope.current = askForChoice ? activeConversationKey : null
      if (askForChoice) {
        if (restored) {
          const { modelId: _id, modelChoice: _choice, ...content } = restored
          composerDraftRef.current = { ...content, modelId: "" }
        }
        dispatch({ type: "chat/setSelectedModelId", modelId: "" })
      }
      const durableChoice = durableDraft && "modelChoice" in durableDraft ? durableDraft.modelChoice : undefined
      const capturedDurableModelId = durableDraft && "modelId" in durableDraft ? durableDraft.modelId : undefined
      const composerIsUntouched = hydrationState.isContentCurrent() && (!restored
        || (restored.body.trim().length === 0 && (restored.references?.length ?? 0) === 0 && restored.attachments.length === 0))
      // Live bug #1 (owner, 9 Oct 2026): an emptied draft is a REVISION, not
      // an absence. A saved copy that is not newer than the last clear holds
      // words that were already sent (or deliberately removed), however late
      // it reached the store; it never comes back over the clear.
      const clearedAtMs = Date.parse(restored?.clearedAt ?? "")
      const durableIsNewerThanClear = !Number.isFinite(clearedAtMs) || Date.parse(durableDraft?.updatedAt ?? "") > clearedAtMs
      let restoredDurableModel = false
      const durableAlreadySent = isDurableDraftAlreadySent({ draft: durableDraft, entries: latestConversationRef.current?.entries })
      const durableFiles = durableDraft?.attachments?.length && !durableAlreadySent && chat.pendingChatAttachments.length === 0
        ? keepUnsentDraftFiles({ files: durableDraft.attachments, updatedAt: durableDraft.updatedAt, entries: latestConversationRef.current?.entries })
          .flatMap((file) => normalizeStoredComposerDraftAttachment(file, workspaceId) ?? []) : []
      if (durableDraft && composerIsUntouched && durableIsNewerThanClear && !durableAlreadySent
        && (durableDraft.body.trim().length > 0 || durableDraft.references.length > 0 || durableDraft.executionContext || durableFiles.length > 0)) {
        durableRestoreRef.current = { conversationKey: conversationKeyAtStart, body: durableDraft.body, updatedAt: durableDraft.updatedAt, withFiles: durableFiles.length > 0 }
        // A cached or explicitly changed binding wins; otherwise the restored
        // draft owns its model and effort before workspace/app fallbacks.
        const durableCapturedPreference = !hasLocallyRestoredModel && hydrationState.isModelCurrent() && durableChoice
          ? { ...buildAgentChatRunChoiceSelection(durableChoice, capturedDurableModelId), reasoningEffort: durableDraft.reasoningEffort as ChatModelIntelligenceLevel | null } : null
        const durableModelPreference = !durableCapturedPreference && !hasLocallyRestoredModel && hydrationState.isModelCurrent()
          ? normalizeStoredWorkspaceModelPreference(durableDraft)
          : null
        patchActiveComposerDraft({
          body: durableDraft.body,
          mode: normalizeStoredComposerDraftMode(durableDraft.mode),
          references: durableDraft.references,
          executionContext: durableDraft.executionContext,
          ...(durableDraft.workspaceRevision ? { workspaceRevision: durableDraft.workspaceRevision } : {}),
          // The next file joins the batch these were uploaded in.
          ...(durableFiles.length > 0 ? { attachments: durableFiles, attachmentBatchId: durableFiles[0]!.batchId, removedAttachments: durableDraft.removedAttachments } : {}),
          ...(durableCapturedPreference ?? (durableModelPreference ? { ...durableModelPreference, modelChoice: undefined } : {})),
        })
        if (durableDraft.workspaceRevision) workspaceRevisionRef.current = durableDraft.workspaceRevision
        dispatch({ type: "chat/setPrompt", prompt: durableDraft.body })
        dispatch({ type: "chat/setComposerReferences", references: durableDraft.references })
        if (durableFiles.length > 0) {
          dispatch({ type: "chat/setAttachmentBatchId", batchId: durableFiles[0]!.batchId })
          dispatch({ type: "chat/setPendingAttachments", attachments: durableFiles })
        }
        if (durableCapturedPreference && durableChoice) {
          restoredDurableModel = true
          selectCapturedChoice(durableChoice, capturedDurableModelId)
          setSelectedChatModelReasoning(durableCapturedPreference.reasoningEffort)
        } else if (durableModelPreference) {
          restoredDurableModel = true
          dispatch({ type: "chat/setSelectedModelId", modelId: durableModelPreference.modelId })
          setSelectedChatModelReasoning(durableModelPreference.reasoningEffort)
        }
      }
      if (composerIsUntouched) void restoreLaterSessionWords(durableDraft?.updatedAt ?? null, () => cancelled)

      if (askForChoice) return
      // Defect D: a filled-in model is no one's choice. The conversation's own
      // saved model (the report may have arrived during the read) comes first,
      // then the app-wide last choice below; the filled-in default never wins.
      const filledIn = !restoredDurableModel && isFilledInModel(conversationKeyAtStart)
      const savedConversationModel = filledIn && !isDraftWorkspaceConversationId(conversationId) ? readSavedConversationModel(latestConversationRef.current) : null
      if (savedConversationModel) {
        applySavedConversationModel(savedConversationModel)
        return
      }
      const canonicalApp = appUiState?.lastModelChoicePreference
      const preference = canonicalApp && !hasLocallyRestoredModel && !restoredDurableModel && hydrationState.isModelCurrent() && !composerDraftRef.current?.modelChoice
        ? resolveAgentChatConfiguredInitialSelection({ inventory: isDraftWorkspaceConversationId(input.conversationId) ? chat.chatConfiguredConnectionInventory : null, preference: canonicalApp })
        : null
      // An unavailable canonical choice falls through to the app/terminal defaults instead of emptying the composer.
      if (preference && isAgentChatRestorableRunChoice({ choice: preference.modelChoice, inventory: chat.chatConfiguredConnectionInventory,
        options: chat.chatModelOptions, connections: chat.chatModelConnections })) {
        applyAppModelChoice(preference, filledIn ? conversationKeyAtStart : null)
        return
      }
      // Defect D (rev 5): the model list this check saw may still have been
      // loading. Over a filled-in model the choice waits for the list instead
      // of being dropped; the late repair below applies it once the loaded
      // list offers it, and never if the loaded list truly lacks it.
      if (preference && filledIn) pendingAppModelChoiceRef.current = { conversationKey: conversationKeyAtStart, preference }
      if (hasLocallyRestoredModel || composerDraftRef.current?.modelChoice) return
      // With a canonical choice saved, the legacy field is only its rollback mirror.
      const durableAppPreference = canonicalApp ? null : appUiState?.lastModelPreference ?? null
      if (!durableAppPreference) return
      // The cache is reseeded whether or not this conversation needs the
      // value: the rest of the boot reads localStorage, and it is empty.
      writeStoredAppModelPreference(durableAppPreference)
      if (!hydrationState.isModelCurrent()) return
      // The order is decided by `resolveStudioModelPreference`, not re-spelled
      // here. The two higher tiers are read from the LIVE refs at apply time,
      // so a model the synchronous restore installed — or one the user picked
      // during the round trip — wins over the durable app-wide fallback, which
      // is the owner's 2026-09-02 rule: a conversation owns its model.
      const liveDraft = composerDraftRef.current
      // Q22: no project tier. The composer's own model, else the last model the
      // person chose anywhere (resolveCodevalancheStudioConversationModelFallback).
      const resolution = resolveStudioModelPreference({
        conversation: liveDraft?.modelId?.trim() && !(filledIn && isFilledInModel(conversationKeyAtStart))
          ? { modelId: liveDraft.modelId, reasoningEffort: liveDraft.reasoningEffort ?? null }
          : null,
        app: durableAppPreference,
      })
      // A conversation that already owns a model is on screen and correct;
      // anything else is this effect's business. Returning on "workspace"
      // instead would leave a saved conversation with no recorded model of its
      // own sitting on "Select model" while the project's preference existed —
      // the old `if (hasSelectedModel) return` shape applied the app-wide
      // value there, so skipping it would be a regression, not a repair.
      if (resolution.source === "conversation" || !resolution.preference) return
      const durableModelId = resolution.preference.modelId
      const durableReasoning = resolution.preference.reasoningEffort
      patchActiveComposerDraft({ modelId: durableModelId, reasoningEffort: durableReasoning })
      dispatch({ type: "chat/setSelectedModelId", modelId: durableModelId })
      setSelectedChatModelReasoning(durableReasoning)
      if (filledIn) markFilledInModel(conversationKeyAtStart)
    })()

    return () => {
      cancelled = true
    }
  }, [activeConversationKey, isActiveConversationChatStateCurrent, modelAuthorityIdentity, session])
  // Defect D (1.1.85.2): the conversation report, or the model list that can
  // offer its saved choice, arrives AFTER the composer opened on a filled-in
  // model (empty local cache, report or catalog still loading: intermittent,
  // after clean and unclean exits alike). The conversation's saved model then
  // takes the composer, else a waiting app-wide last choice once the list
  // offers it -- unless someone picked a model or an effort in between: a pick
  // is never overridden, and unavailable app defaults are never applied.
  const savedConversationModelKey = JSON.stringify([input.conversation?.modelPreference ?? null,
    input.conversation?.modelId ?? null, input.conversation?.reasoningEffort ?? null,
    Boolean(input.conversation?.entries?.length || input.conversation?.entryTotal)])
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent || activeConversationKeyRef.current !== activeConversationKey) return
    if (!isFilledInModel(activeConversationKey)) return
    const saved = isDraftWorkspaceConversationId(input.conversationId) ? null : readSavedConversationModel(input.conversation)
    if (saved) {
      applySavedConversationModel(saved)
      return
    }
    const pending = pendingAppModelChoiceRef.current
    if (pending?.conversationKey !== activeConversationKey || !isAgentChatRestorableRunChoice({ choice: pending.preference.modelChoice,
      inventory: chat.chatConfiguredConnectionInventory, options: chat.chatModelOptions, connections: chat.chatModelConnections })) return
    applyAppModelChoice(pending.preference, activeConversationKey)
  }, [activeConversationKey, isActiveConversationChatStateCurrent, modelAuthorityIdentity, savedConversationModelKey,
    chat.chatConfiguredConnectionInventory, chat.chatModelOptions, chat.chatModelConnections, chat.chatModelsStatus])
  // The transcript can arrive after the saved draft: words put back from the
  // saved copy leave the box once the conversation shows them as sent, or the
  // queue holds them, as long as the person has not touched them.
  useEffect(() => {
    const restored = durableRestoreRef.current
    if (!restored || restored.conversationKey !== activeConversationKey) return
    const live = composerDraftRef.current?.body ?? ""
    if (live !== restored.body) { durableRestoreRef.current = null; return }
    const queued = readQueuedAsSentEntries(chat.queuedPrompts)
    if (restored.withFiles) {
      const unsent = (files: StudioChatState["pendingChatAttachments"]) => keepUnsentDraftFiles({ files, updatedAt: restored.updatedAt, entries: [...input.conversation?.entries ?? [], ...queued] })
      const files = composerDraftRef.current?.attachments ?? []
      const kept = unsent(files)
      if (kept.length < files.length) {
        patchActiveComposerDraft({ attachments: kept })
        dispatch({ type: "chat/setPendingAttachments", attachments: unsent(chat.pendingChatAttachments) })
      }
    }
    if (!isDurableDraftAlreadySent({ draft: restored, entries: input.conversation?.entries })
      && !isDurableDraftAlreadySent({ draft: restored, entries: queued })) return
    durableRestoreRef.current = null
    patchActiveComposerDraft({ body: "" })
    dispatch({ type: "chat/setPrompt", prompt: "" })
  }, [activeConversationKey, input.conversation?.entries, chat.queuedPrompts, chat.agentPrompt])
  /**
   * THE LAST RUNG OF THE MODEL CHAIN (audit 2026-09-11 §5.2 point 4).
   *
   * conversation > workspace > app is what the three effects above install.
   * When all three said nothing the composer said "Select model" — which is
   * the reference system: the account restore fails `exchange_invalid`, so
   * Studio runs as the Guest tenant, whose `lastModelPreference` is null, with
   * `settings.defaultModelId` null beside it and five connected providers.
   *
   * This rung fires ONLY into an empty selection, so an explicit choice is
   * never overridden, and it deliberately does NOT write the draft: the
   * durable app preference may still be in flight, and a default that marked
   * the draft's model as mutated would suppress it. The chosen row is the
   * first that can ACTUALLY run — the same rule the submit gate applies — so a
   * default can never be a row whose Send would be refused.
   */
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent) return
    if (chat.chatModelsStatus === "loading") return
    if (chat.chatModelsReadOnlyPresentation || unresolvedAutomaticScope.current === activeConversationKey) return
    if (!mayOpenOnDefaultModel) return
    if (chat.selectedChatRunChoice || chat.selectedChatModelId?.trim() || locallyRestoredComposerModelRef.current) return
    // Local restore runs earlier in this effect flush. Its dispatch has not
    // rendered yet, but its live draft already owns the restored selection.
    if (composerDraftRef.current?.modelChoice || composerDraftRef.current?.modelId?.trim()) return
    if (!terminalDefaultChatModelId) {
      // No catalog row can run, but an account added inside the app can.
      const connected = resolveAgentChatConfiguredFallbackSelection(chat.chatConfiguredConnectionInventory)
      if (connected) selectCapturedChoice(connected)
      return
    }
    const terminalOption = chat.chatModelOptions.find(option => option.id === terminalDefaultChatModelId)
    const terminalChoice = terminalOption?.modelChoice
    const preferred = terminalOption?.isDefault === true ? resolveAgentChatConfiguredInitialSelection({ inventory: chat.chatConfiguredConnectionInventory, terminalModelId: terminalDefaultChatModelId, terminalChoice }) : null
    if (preferred) selectCapturedChoice(preferred.modelChoice)
    else dispatch({ type: "chat/setSelectedModelId", modelId: terminalDefaultChatModelId })
  }, [
    isActiveConversationChatStateCurrent,
    chat.chatModelsStatus,
    chat.chatModelsReadOnlyPresentation,
    chat.selectedChatModelId,
    chat.selectedChatRunChoice,
    chat.chatConfiguredConnectionInventory,
    chat.chatModelOptions,
    terminalDefaultChatModelId,
    mayOpenOnDefaultModel,
  ])
  /**
   * A window that is going away must not take the last debounced sentence with
   * it. `pagehide` fires on the teardown the shell actually performs.
   */
  useEffect(() => {
    if (typeof window === "undefined") return
    const flush = () => flushPendingStudioDurableWrites()
    const leave = () => flushPendingStudioDurableWrites({ leaving: true })
    window.addEventListener("pagehide", leave)
    document.addEventListener("visibilitychange", flush)
    return () => {
      window.removeEventListener("pagehide", leave)
      document.removeEventListener("visibilitychange", flush)
      flush()
    }
  }, [])
  // Made already, but with no message and no model of its own, neither saved nor
  // in its draft: like New task, it opens on the person's last choice or the default.
  const report = input.conversation
  const hasNoModelOfItsOwn = Boolean(report && !report.entries?.length && !report.entryTotal && !report.modelPreference && !report.modelId?.trim()
    && (savedModelRead ? !savedModelRead.draftOwnsModel : mayOpenOnDefaultModel))
  return { hasNoModelOfItsOwn, isReadingSavedModel: !savedModelRead && !mayOpenOnDefaultModel && !chat.selectedChatRunChoice && !chat.selectedChatModelId?.trim() }
}
