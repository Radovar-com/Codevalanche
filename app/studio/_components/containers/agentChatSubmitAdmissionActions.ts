import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { CodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission"
import { hasCurrentCodevalancheStudioNativePermission } from "../codevalancheStudioComposerSubmitGate.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import type { StudioAction } from "@/app/studio/_state/studioReducer"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import type { CodevalancheGoalRecord } from "@/lib/agent/codevalancheAgentRuntimeContracts.ts"
import type { CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { describeCodevalancheStudioComposerFollowUpNotQueuedNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel"
import { DRAFT_WORKSPACE_CONVERSATION_ID, isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace"
import { beginAgentChatSubmissionPresentation, settleAgentChatSubmissionPresentation, type AgentChatMaterializedDraft, type AgentChatSubmissionPresentation } from "./agentChatDraftConversationMaterialization"
import { beginStudioConversationChatDraftAuthorityHandoff, retargetStudioConversationChatDraftAuthority, type StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"
import { buildStudioConversationHref, nameStudioConversationInAddress } from "./agentChatContainerHelpers"
import { buildStudioChatConversationKey } from "./studioConversationChatState"
import { isCodevalancheDesktopRunnableLocalChatModel } from "./studioChatModelRouting"
import { agentChatDraftHasExactModelChoice, selectAgentChatRunRoute, selectAgentChatRunChoiceRoute } from "./agentChatRunRouteSelection"
import { resolveStudioSubmittedDraftActiveRunKind, formatStudioActiveRunConflictMessage } from "./agentChatCommandAndRunHelpers"
import type { StudioActiveRunKind, StudioActiveRunRegistry, StudioAgentRunContext, StudioRunAuthorityFence } from "./useStudioRunController"
import type { AgentChatRunPresentationScope } from "./agentChatRunPresentationScope"
import type { createAgentChatAdmissionCancelLatch } from "./agentChatStopRunActions"

type SubmissionSlot = { admissionToken?: symbol; pendingHandovers: number }
export type AgentChatSubmitSlots = Map<string, SubmissionSlot>

function openSubmissionSlot(slots: AgentChatSubmitSlots, conversationKey: string): SubmissionSlot {
  let slot = slots.get(conversationKey)
  if (!slot) slots.set(conversationKey, slot = { pendingHandovers: 0 })
  return slot
}

function releaseSubmissionSlotIfIdle(slots: AgentChatSubmitSlots, conversationKey: string, slot: SubmissionSlot) {
  if (!slot.admissionToken && slot.pendingHandovers === 0) slots.delete(conversationKey)
}

/** A handover keeps its own claim while another Send may still be awaiting admission. */
export function holdAgentChatSubmissionHandover(slots: AgentChatSubmitSlots, conversationKey: string): () => void {
  const slot = openSubmissionSlot(slots, conversationKey)
  slot.pendingHandovers += 1
  return () => {
    slot.pendingHandovers -= 1
    releaseSubmissionSlotIfIdle(slots, conversationKey, slot)
  }
}

const CHAT_RESET = "chat/resetRunningProgress" as const, CHAT_PENDING = "chat/setPendingPrompt" as const

/** A draft mirror belongs only to the screen waiting for its accepted route. */
export function clearAgentChatDraftSubmissionOnNavigation(
  previousConversationKey: string,
  conversationKey: string,
  dispatch: (conversationKey: string, action: StudioAction) => void,
) {
  if (previousConversationKey === conversationKey ||
    !previousConversationKey.endsWith(`:${DRAFT_WORKSPACE_CONVERSATION_ID}`)) return
  dispatch(previousConversationKey, { type: CHAT_PENDING, prompt: null })
  dispatch(previousConversationKey, { type: CHAT_RESET })
  dispatch(previousConversationKey, { type: "chat/setRunning", isRunning: false })
}

type NativeDraftSubmissionInput = {
  onAdmittedConversation?: (key: string) => void
  isPermissionPolicyCurrent: () => boolean
  onConversationMaterialized?: import("../codevalancheStudioChatPanelProps").StudioChatSubmissionContext["onConversationMaterialized"]
  draft: StudioChatRunPromptDraft
  submittedModelId?: string
  submittedModel: CodevalancheChatModelOption | null
  bypassSubmitLock?: boolean
  activeGoalOverride?: CodevalancheGoalRecord | null
  modelAuthorityTicket?: StudioConversationChatAuthorityTicket
}

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type ToastInput = Parameters<ReturnType<typeof import("./useAgentChatRunningReview").useAgentChatRunningReview>["setStudioFeedbackToast"]>[0]
type RunActions = {
  input: { selectedWorkspace: CodevalancheWorkspaceManifest; conversationId: string;
    setError: (message: CodevalancheStudioDisplayMessage | null) => void }
  router: { push: (href: string) => void; replace: (href: string) => void; refresh: () => void }
  isSubmittingRef: { current: AgentChatSubmitSlots }
  admissionCancelLatchRef: { current: ReturnType<typeof createAgentChatAdmissionCancelLatch> }
  setSubmissionPresentation: (next: AgentChatSubmissionPresentation | null | ((current: AgentChatSubmissionPresentation | null) => AgentChatSubmissionPresentation | null)) => void
  materializingDraftsRef: { current: ReturnType<typeof import("./agentChatMaterializingFollowUp").createAgentChatMaterializingDrafts> }
  composerDraftRef?: ComposerDraftPorts["composerDraftRef"]
  activeStudioRunRegistry: StudioActiveRunRegistry
  adoptActiveRunContext: (context: StudioAgentRunContext) => void
  getActiveRunContext: () => StudioAgentRunContext
  activeConversationKeyRef: { current: string }
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  getConversationChatState: (conversationKey: string) => { pendingPrompt: StudioChatRunPromptDraft | null }
  latestModelAuthorityIdentityRef: { current: string }
  latestModelAuthoritySurfaceRef: { current: StudioConversationChatAuthorityTicket }
  captureCurrentModelAuthorityTicket: StudioRunAuthorityFence["captureCurrentModelAuthorityTicket"]
  isModelAuthorityTicketCurrent: StudioRunAuthorityFence["isModelAuthorityTicketCurrent"]
  isRunModelAuthorityCurrent: StudioRunAuthorityFence["isRunModelAuthorityCurrent"]
  runWithCurrentModelAuthority: StudioRunAuthorityFence["runWithCurrentModelAuthority"]
  beginModelAuthorityContinuation: StudioRunAuthorityFence["beginModelAuthorityContinuation"]
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  createRunPresentationScope: (context: StudioAgentRunContext) => AgentChatRunPresentationScope<ToastInput, CodevalancheStudioDisplayMessage>
  materializeDraftConversationForSubmit: (draft: StudioChatRunPromptDraft, isAuthorityCurrent: () => boolean) => Promise<AgentChatMaterializedDraft | null>
  finalizeNativePermissionForSubmit?: (
    conversationId: string,
    provisionalConversation: boolean,
    confirmedMode: string | undefined,
    isAuthorityCurrent: () => boolean,
    readDetachedPermission?: () => { permission: CodevalancheNativePermission | null } | null,
    submitted?: CodevalancheNativePermission | null,
  ) => Promise<CodevalancheNativePermission | null>
  adoptNativePermissionSelectionsForConversation?: (fromConversationId: string, toConversationId: string) => void
  readNativePermissionForSubmit?: (submitted?: CodevalancheNativePermission | null) => CodevalancheNativePermission | null
  /** "kept-newer": the box already holds other words, so this draft is still only in the caller's hands. */
  restoreSubmittedDraftToComposer: (draft: StudioChatRunPromptDraft, context: StudioAgentRunContext) => "kept-newer" | void
  returnDetachedDraftToNewTask: (draft: StudioChatRunPromptDraft) => void
  setStudioFeedbackToast?: (toast: ToastInput) => void
  /** False once another project replaced this chat: its own box is no longer the one on screen. */
  isChatOpen?: () => boolean
  runCodevalancheDesktopAgentProtocolDraft: (draft: StudioChatRunPromptDraft, context: StudioAgentRunContext, options: {
    isPermissionPolicyCurrent?: () => boolean; activeRunKind?: StudioActiveRunKind; activeGoalOverride?: CodevalancheGoalRecord | null;
    ensureSubmittedConversationRoute?: () => void; modelAuthorityTicket: StudioConversationChatAuthorityTicket;
    initialStartAttempt?: symbol;
    originatesFromQueueDrain?: boolean }) => Promise<void>
}

type MaterializedChatDraftRun = {
  isPermissionPolicyCurrent?: () => boolean
  draft: StudioChatRunPromptDraft
  runContext: StudioAgentRunContext
  submittedModelId?: string
  submittedModel: CodevalancheChatModelOption | null
  activeGoalOverride?: CodevalancheGoalRecord | null
  ensureSubmittedConversationRoute?: () => void
  modelAuthorityTicket: StudioConversationChatAuthorityTicket
  // A queued drain owns the row on the durable server queue: a refusal must
  // leave it LISTED (to steer or Retry), never copy it back into the composer
  // -- restoring it there is the follow-up that bounced back on every claim.
  originatesFromQueueDrain?: boolean
  initialStartAttempt?: symbol
  onSubmittedRunSettled?: () => void
}
type AdmittedChatDraft = {
  sendKey: string
  presentation: ReturnType<RunActions["createRunPresentationScope"]>
  options: Parameters<RunActions["runCodevalancheDesktopAgentProtocolDraft"]>[2]
}

/** Owns submit admission, materialization handoff, and exact run-route selection. */
export function createAgentChatSubmitAdmissionActions(ports: RunActions) {
  const { input, router, isSubmittingRef, admissionCancelLatchRef,
    setSubmissionPresentation, materializingDraftsRef, activeStudioRunRegistry,
    adoptActiveRunContext, getActiveRunContext, activeConversationKeyRef, dispatchChatActionForConversation,
    latestModelAuthorityIdentityRef, latestModelAuthoritySurfaceRef, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, isRunModelAuthorityCurrent, runWithCurrentModelAuthority, beginModelAuthorityContinuation,
    patchActiveComposerDraft, createRunPresentationScope, materializeDraftConversationForSubmit,
    restoreSubmittedDraftToComposer, returnDetachedDraftToNewTask, runCodevalancheDesktopAgentProtocolDraft } = ports
  // SOL-24n 0019 (campaign 1.1.74.18, D18 rounds 7/8/15/16): the send each conversation's
  // run was started with, by its admission key. A second gesture of the same send (the
  // second click of a double-click, Enter then a click) rebuilds the draft under that same
  // key while the run it started holds the conversation.
  // This factory runs on every render. Pending sends belong to the container
  // so a redraw cannot forget the key of a gesture already in flight.
  const pendingSends = readStartedSends(materializingDraftsRef)
  async function submitDraftAfterPermission(inputDraft: NativeDraftSubmissionInput) {
    if (!inputDraft.isPermissionPolicyCurrent()) return false
    const modelAuthorityTicket = inputDraft.modelAuthorityTicket || captureCurrentModelAuthorityTicket()
    if (!modelAuthorityTicket || !isModelAuthorityTicketCurrent(modelAuthorityTicket)) return false
    const submissionConversationKey = modelAuthorityTicket.conversationKey
    const slots = isSubmittingRef.current
    if (slots.has(submissionConversationKey) && !inputDraft.bypassSubmitLock) return false
    const submissionToken = Symbol()
    const slot = openSubmissionSlot(slots, submissionConversationKey)
    slot.admissionToken = submissionToken
    admissionCancelLatchRef.current.markAttempt(submissionConversationKey, submissionToken)
    const settleSubmission = () => {
      if (slot.admissionToken === submissionToken) {
        delete slot.admissionToken
        releaseSubmissionSlotIfIdle(slots, submissionConversationKey, slot)
      }
      setSubmissionPresentation((current) =>
        settleAgentChatSubmissionPresentation(current, inputDraft.draft.id))
    }
    const shouldNavigateToMaterializedConversation = isDraftWorkspaceConversationId(inputDraft.draft.conversationId)
    let handedToRun = false
    try {
    const presentationConversationKey = activeConversationKeyRef.current
    admissionCancelLatchRef.current.markAttempt(presentationConversationKey, submissionToken)
    setSubmissionPresentation(beginAgentChatSubmissionPresentation({
      draftId: inputDraft.draft.id,
      conversationKey: presentationConversationKey,
    }))
    // "+" was pressed again: the picks and the box of New task are the next
    // message's from here on. This Send keeps what it had at that moment.
    let detached: { permission: CodevalancheNativePermission | null; policyCurrent: boolean } | null = null
    let picks = { permission: structuredClone(inputDraft.draft.nativePermission ?? null), policyCurrent: true }
    // A pick made for another agent is not this message's: it keeps the last one its own agent had.
    const readPicks = () => {
      const permission = ports.readNativePermissionForSubmit?.(inputDraft.draft.nativePermission) ?? null
      const own = hasCurrentCodevalancheStudioNativePermission({ harnessId: inputDraft.draft.modelChoice?.harnessId, permission, policyReady: true })
      return { permission: own && permission ? structuredClone(permission) : picks.permission, policyCurrent: inputDraft.isPermissionPolicyCurrent() }
    }
    const isNewTaskShown = () => latestModelAuthoritySurfaceRef.current.conversationKey === submissionConversationKey
    const detach = (kept: NonNullable<typeof detached>) => {
      detached = kept
      modelAuthorityTicket.draftMaterializationDetached = true
      if (startedRunContext) startedRunContext.presentationReleased = true
      releaseDraftPresentation(null)
      settleSubmission()
      admissionCancelLatchRef.current.detachAttempt(presentationConversationKey, submissionToken)
    }
    // Opening another conversation does not take back a Send. It goes on in
    // the conversation it is creating, with the picks New task last showed.
    let left = false
    const isLeaving = () => shouldNavigateToMaterializedConversation && !isNewTaskShown() && !detached && !startedRunContext
      && modelAuthorityTicket.draftMaterializationTargetConversationKey !== latestModelAuthoritySurfaceRef.current.conversationKey
    const noticeLeaving = () => {
      if (!isLeaving()) return
      left = true
      detach(picks)
    }
    // Nobody is looking at New task, or at the conversation it became, to see the words come back.
    const announceUnsent = (created?: StudioAgentRunContext) => {
      if (!detached) return
      ports.setStudioFeedbackToast?.({ kind: "error", message: describeCodevalancheStudioComposerFollowUpNotQueuedNotice() })
      // No run brings the created conversation into the list, and the words wait in it.
      if (created && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", { detail: { remoteWorkspaceId: created.workspaceId } }))
      }
    }
    const isSameAccount = () => latestModelAuthorityIdentityRef.current === modelAuthorityTicket.modelAuthorityIdentity
    const isPermissionPolicyCurrent = () => detached ? detached.policyCurrent : inputDraft.isPermissionPolicyCurrent()
    let startedRunContext: StudioAgentRunContext | null = null
    const isMaterializationAuthorityCurrent = () => {
      noticeLeaving()
      return isModelAuthorityTicketCurrent(modelAuthorityTicket)
    }
    const materializationAuthorityContinuation = shouldNavigateToMaterializedConversation &&
      beginStudioConversationChatDraftAuthorityHandoff({
        ticket: modelAuthorityTicket,
        currentAuthority: latestModelAuthoritySurfaceRef.current,
      })
      // Asked while the page is being drawn: it only looks. The page says the person left once it is drawn.
      ? beginModelAuthorityContinuation(modelAuthorityTicket, () => isLeaving() || isModelAuthorityTicketCurrent(modelAuthorityTicket))
      : null
    if (shouldNavigateToMaterializedConversation && !materializationAuthorityContinuation) {
      settleSubmission()
      return false
    }
    const optimisticDraftRunKey = shouldNavigateToMaterializedConversation
      ? mirrorSubmittedDraftRunToActiveDraft(inputDraft.draft, presentationConversationKey)
      : null
    let draftPresentation: "starting" | "acknowledged" | "released" = "starting"
    // null: New task itself was opened again, so whatever it still draws of this send goes.
    const releaseDraftPresentation = (nextConversationKey?: string | null) => {
      const previous = draftPresentation
      draftPresentation = "released"
      if (!optimisticDraftRunKey || previous === "released") return
      if (nextConversationKey === null) {
        clearMirroredSubmittedDraftRun(optimisticDraftRunKey)
      } else if (nextConversationKey !== undefined) {
        clearAgentChatDraftSubmissionOnNavigation(optimisticDraftRunKey, nextConversationKey, dispatchChatActionForConversation)
      } else if (previous === "starting") {
        clearMirroredSubmittedDraftRun(optimisticDraftRunKey)
      }
    }
    // A message sent while this New task becomes a conversation waits on this
    // and is queued in the conversation it became; every way out of this
    // submit answers it — with the conversation only when its run started
    // (lane L2-A, round 6).
    const materializingFollowUps = shouldNavigateToMaterializedConversation
      ? materializingDraftsRef.current.open(submissionConversationKey, {
          isRetired: () => !isMaterializationAuthorityCurrent(),
          draftId: ports.composerDraftRef?.current?.id,
          acknowledged: () => draftPresentation === "acknowledged",
          releasePresentation: (nextConversationKey) => {
            releaseDraftPresentation(nextConversationKey)
            // Left for another conversation once its run was asked for: what comes back must not count on New task's screen.
            if (startedRunContext && nextConversationKey !== startedRunContext.conversationKey) startedRunContext.presentationReleased = true
          },
          release: () => {
            // The late receipt still belongs to the old Send. Its lock does not.
            releaseDraftPresentation()
            settleSubmission()
            admissionCancelLatchRef.current.clearAttempt(submissionToken)
          },
          detach: () => detach(readPicks()),
          keep: () => { if (isNewTaskShown()) picks = readPicks() },
          isDetached: () => detached !== null,
        })
      : null
    let materialized: AgentChatMaterializedDraft | null = shouldNavigateToMaterializedConversation
      ? await materializeDraftConversationForSubmit(inputDraft.draft, () => isMaterializationAuthorityCurrent() && !left).finally(() => {
          settleSubmission()
          materializationAuthorityContinuation?.finish()
        })
      : prepareExistingConversationSubmission(inputDraft.draft, getActiveRunContext(), input.selectedWorkspace.id)
    if (!materialized) {
      releaseDraftPresentation()
      materializingFollowUps?.settle(null)
      if (isMaterializationAuthorityCurrent()) {
        if (detached || ports.isChatOpen?.() === false) returnDetachedDraftToNewTask(inputDraft.draft)
        // The box may hold newer words by now: both are unsent, so both stay.
        else if (restoreSubmittedDraftToComposer(inputDraft.draft, getActiveRunContext()) === "kept-newer") returnDetachedDraftToNewTask(inputDraft.draft)
      } else if (latestModelAuthorityIdentityRef.current === modelAuthorityTicket.modelAuthorityIdentity) {
        // The person moved on, or the model settings changed meanwhile: same account, same unsent words.
        returnDetachedDraftToNewTask(inputDraft.draft)
      }
      // New task opened again already shows why.
      if (left && isSameAccount()) announceUnsent()
      return false
    }
    noticeLeaving()
    if (
      shouldNavigateToMaterializedConversation &&
      !retargetStudioConversationChatDraftAuthority({
        ticket: modelAuthorityTicket,
        authorityRef: latestModelAuthoritySurfaceRef,
        materializedWorkspaceId: materialized.runContext.workspaceId,
        materializedConversationKey: materialized.runContext.conversationKey,
      })
    ) {
      releaseDraftPresentation()
      // The conversation exists but its run is not started: the person moved
      // on while it was being created. The words New task's box gave up wait
      // in that conversation's box — it carries them as its title — unless
      // another account is signed in now. RETIRED HERE (lane L2-A, round 6):
      // this exit returned with the box already emptied and the words nowhere.
      if (isSameAccount()) {
        restoreSubmittedDraftToComposer(materialized.draft, { ...materialized.runContext, presentationReleased: detached !== null })
        announceUnsent(materialized.runContext)
      }
      materializingFollowUps?.settle(null)
      return false
    }
    if (ports.finalizeNativePermissionForSubmit) {
      let finalPermission: CodevalancheNativePermission | null
      let finalized: boolean
      try {
        finalPermission = await ports.finalizeNativePermissionForSubmit(
          materialized.runContext.conversationId, shouldNavigateToMaterializedConversation, materialized.confirmedPermissionMode,
          isMaterializationAuthorityCurrent, () => detached, inputDraft.draft.nativePermission,
        )
        finalized = hasCurrentCodevalancheStudioNativePermission({ harnessId: materialized.draft.modelChoice?.harnessId,
          permission: finalPermission, policyReady: true })
      } catch {
        finalPermission = null
        finalized = false
      }
      if (!finalized) {
        releaseDraftPresentation()
        // Model settings that changed meanwhile stop the Send, and the words stay.
        if (isSameAccount()) {
          if (left) announceUnsent(materialized.runContext)
          else input.setError(studioT("studio.previewAnnotation.turn.permissionUnavailable"))
          // New task is still on screen until admission. The retry keeps the
          // draft's key so creation resolves to the same conversation.
          const retryInNewTask = shouldNavigateToMaterializedConversation && !detached
            && activeConversationKeyRef.current === submissionConversationKey
          materializingFollowUps?.settle(null)
          const restored = restoreSubmittedDraftToComposer(materialized.draft, retryInNewTask ? getActiveRunContext() : { ...materialized.runContext, presentationReleased: detached !== null })
          if (retryInNewTask && restored === "kept-newer") returnDetachedDraftToNewTask(materialized.draft)
        }
        materializingFollowUps?.settle(null)
        return false
      }
      materialized = { ...materialized, draft: { ...materialized.draft, nativePermission: finalPermission } }
    }
    noticeLeaving()
    // Stopped, then left: nobody waits for this message to start any more, so it does not.
    const stoppedThenLeft = detached !== null && admissionCancelLatchRef.current.hasPendingStop(submissionToken)
    if (stoppedThenLeft || !isPermissionPolicyCurrent() || !runWithCurrentModelAuthority(modelAuthorityTicket, () => undefined).started) {
      releaseDraftPresentation()
      if (isSameAccount()) {
        restoreSubmittedDraftToComposer(materialized.draft, { ...materialized.runContext, presentationReleased: detached !== null })
        announceUnsent(materialized.runContext)
      }
      // A message stopped behind this one waits beside it, in the conversation both were written for.
      materializingFollowUps?.settle(!stoppedThenLeft ? null : {
        workspaceId: materialized.runContext.workspaceId,
        conversationId: materialized.runContext.conversationId,
        conversationKey: materialized.runContext.conversationKey,
      })
      return false
    }
    const runContext: StudioAgentRunContext = shouldNavigateToMaterializedConversation
      ? { ...materialized.runContext, presentationConversationKey, presentationReleased: detached !== null }
      : materialized.runContext
    startedRunContext = runContext
    admissionCancelLatchRef.current.markAttempt(runContext.conversationKey, submissionToken)
    try {
      const materializedConversationHref = shouldNavigateToMaterializedConversation
        ? buildStudioConversationHref(input.selectedWorkspace.id, runContext.conversationId)
        : null
      const ensureMaterializedConversationRoute = () => {
        if (!materializedConversationHref) return
        if (activeConversationKeyRef.current === runContext.conversationKey) {
          // The project's own link names no conversation, and a refresh can show the new one
          // before its run answers: the page is right, its address still has to say so.
          const href = ports.isChatOpen?.() === false || typeof window === "undefined" ? null
            : nameStudioConversationInAddress(window.location, runContext.workspaceId, runContext.conversationId)
          if (href) router.replace(href)
          return
        }
        if (draftPresentation === "released") return
        if (activeConversationKeyRef.current !== presentationConversationKey || ports.isChatOpen?.() === false) return
        if (draftPresentation === "starting") {
          draftPresentation = "acknowledged"
          ports.adoptNativePermissionSelectionsForConversation?.(inputDraft.draft.conversationId!, runContext.conversationId)
          inputDraft.onConversationMaterialized?.({ workspaceId: runContext.workspaceId, fromConversationId: inputDraft.draft.conversationId ?? DRAFT_WORKSPACE_CONVERSATION_ID, toConversationId: runContext.conversationId })
        }
        router.push(materializedConversationHref)
      }
      const runInput: MaterializedChatDraftRun = {
        isPermissionPolicyCurrent,
        draft: materialized.draft,
        runContext,
        submittedModelId: inputDraft.submittedModelId,
        submittedModel: inputDraft.submittedModel,
        activeGoalOverride: inputDraft.activeGoalOverride,
        modelAuthorityTicket,
        initialStartAttempt: submissionToken,
        ensureSubmittedConversationRoute: shouldNavigateToMaterializedConversation && materializedConversationHref
          ? ensureMaterializedConversationRoute
          : undefined,
        onSubmittedRunSettled: optimisticDraftRunKey ? () => {
          // Native startup can still refuse after materialization (including a
          // failed lifecycle chunk). Keep the words recoverable on this screen.
          // Once navigation has been acknowledged, its mounted route owns the
          // cleanup: retracting here could flash the centered composer again.
          if (draftPresentation !== "starting") return
          if (ports.getConversationChatState &&
            ports.getConversationChatState(optimisticDraftRunKey).pendingPrompt?.id !== inputDraft.draft.id) return
          if (activeConversationKeyRef.current === optimisticDraftRunKey &&
            latestModelAuthorityIdentityRef.current === modelAuthorityTicket.modelAuthorityIdentity) {
            restoreSubmittedDraftToComposer(inputDraft.draft, {
              ...runContext,
              conversationId: inputDraft.draft.conversationId ?? DRAFT_WORKSPACE_CONVERSATION_ID,
              conversationKey: optimisticDraftRunKey,
            })
          }
          releaseDraftPresentation()
        } : undefined,
      }
      const admitted = admitMaterializedChatDraft(runInput)
      if (admitted) {
        inputDraft.onAdmittedConversation?.(runContext.conversationKey)
        trackPendingSend(admitted, runCodevalancheDesktopAgentProtocolDraft(runInput.draft, runInput.runContext, admitted.options),
          runInput.onSubmittedRunSettled)
      }
      const didStartRun = admitted !== null
      if (!didStartRun) releaseDraftPresentation()
      if (didStartRun) {
        handedToRun = true
        // Lot G — G3 (TR-07): the route is entered by the run lifecycle right
        // after the run id is stored (or at its end when no run started), no
        // longer here, the moment the run is launched. Entering it here raced
        // `/runs`: the new route's restore effect ran before the run id
        // existed and the turn had no live state.
        if (shouldNavigateToMaterializedConversation) router.refresh()
        materializingFollowUps?.settle({
          workspaceId: runContext.workspaceId,
          conversationId: runContext.conversationId,
          conversationKey: runContext.conversationKey,
        })
      } else {
        if (shouldNavigateToMaterializedConversation) router.refresh()
      }
      return didStartRun
    } catch (error) {
      releaseDraftPresentation()
      const message = error instanceof Error ? error.message : studioT("studio.componentCopy.routeFailed")
      if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) {
        createRunPresentationScope(runContext).setError(message)
        restoreSubmittedDraftToComposer(materialized.draft, runContext)
      }
      return false
    } finally {
      // Settles only what the paths above left open: no conversation to join.
      materializingFollowUps?.settle(null)
    }
    } finally {
      if (!shouldNavigateToMaterializedConversation) settleSubmission()
      if (!handedToRun) admissionCancelLatchRef.current.clearAttempt(submissionToken)
    }
  }
  function mirrorSubmittedDraftRunToActiveDraft(
    draft: StudioChatRunPromptDraft,
    expectedConversationKey: string,
  ): string | null {
    const draftConversationKey = activeConversationKeyRef.current
    if (draftConversationKey !== expectedConversationKey) return null
    if (!draftConversationKey.endsWith(`:${DRAFT_WORKSPACE_CONVERSATION_ID}`)) return null
    dispatchChatActionForConversation(draftConversationKey, { type: CHAT_PENDING, prompt: draft })
    dispatchChatActionForConversation(draftConversationKey, { type: "chat/setPrompt", prompt: "" })
    patchActiveComposerDraft({ body: "" })
    dispatchChatActionForConversation(draftConversationKey, { type: CHAT_RESET })
    dispatchChatActionForConversation(draftConversationKey, {
      type: "chat/setRunningProgress",
      elapsedMs: 0,
      label: studioT("studio.core.startingConversation"),
    })
    dispatchChatActionForConversation(draftConversationKey, {
      type: "chat/setRunning",
      isRunning: true,
      startedAtMs: Date.now(),
    })
    input.setError(null)
    return draftConversationKey
  }
  function clearMirroredSubmittedDraftRun(draftConversationKey: string) {
    dispatchChatActionForConversation(draftConversationKey, { type: CHAT_PENDING, prompt: null })
    dispatchChatActionForConversation(draftConversationKey, { type: CHAT_RESET })
    dispatchChatActionForConversation(draftConversationKey, { type: "chat/setRunning", isRunning: false })
  }
  function selectRunRouteForDraft(
    draft: StudioChatRunPromptDraft,
    submittedModelId: string | undefined,
    submittedModel: CodevalancheChatModelOption | null,
  ) {
    const desktopModelWorkspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot({
      id: input.selectedWorkspace.id,
      rootDir: input.selectedWorkspace.rootDir,
    })
    if (isCodevalancheAgentDefaultRunChoice(draft.modelChoice)) {
      try { readCodevalancheAgentDefaultRunSelection(draft) } catch {
        return { kind: "blocked" as const, message: studioT("studio.runFlow.selectExactBinding"), restoreDraft: true as const }
      }
      if (submittedModelId !== undefined || submittedModel !== null) return { kind: "blocked" as const,
        message: studioT("studio.runFlow.selectExactBinding"), restoreDraft: true as const }
      return selectAgentChatRunChoiceRoute({ modelChoice: draft.modelChoice,
        hasDesktopModelWorkspaceRoot: Boolean(desktopModelWorkspaceRoot), hasDesktopModeWorkspaceRoot: Boolean(desktopModelWorkspaceRoot) })
    }
    if (typeof submittedModelId !== "string") return { kind: "blocked" as const,
      message: studioT("studio.runFlow.selectExactBinding"), restoreDraft: true as const }
    const selectedLocalModelIsRunnable = isCodevalancheDesktopRunnableLocalChatModel(submittedModel, submittedModelId)
    const desktopMode = readCodevalancheDesktopModeFromGlobal()
    return selectAgentChatRunRoute({
      mode: draft.mode,
      submittedPrompt: draft.body,
      submittedModelId,
      attachmentCount: draft.attachments.length,
      selectedLocalModelIsRunnable,
      selectedLocalModelIsCodingEnabled: submittedModel?.isLocalCodingEnabled === true,
      hasDesktopModelWorkspaceRoot: Boolean(desktopModelWorkspaceRoot),
      desktopModeEnabled: desktopMode.enabled,
      hasDesktopModeWorkspaceRoot: Boolean(desktopModelWorkspaceRoot),
      // Prefer the resolved option's binding, but fall back to the DRAFT's own
      // exact choice: a queued follow-up whose model has left the conversation's
      // current options is self-describing and must stay runnable, not bounce
      // back to the composer and re-claim every lease.
      hasExactModelChoice: agentChatDraftHasExactModelChoice(
        submittedModel?.modelChoice ?? draft.modelChoice,
      ),
    })
  }
  /**
   * The checks before a materialized draft may run -- authority, route, the same send again, a
   * conflicting run -- in their original order. Its answer is the decision: null refuses (any
   * message already shown), otherwise the claimed send and the options its run starts with.
   * The caller starts the run itself and hands it to `trackPendingSend`.
   */
  function admitMaterializedChatDraft(inputDraft: MaterializedChatDraftRun): AdmittedChatDraft | null {
    if (inputDraft.isPermissionPolicyCurrent && !inputDraft.isPermissionPolicyCurrent()) return null
    if (!isRunModelAuthorityCurrent(inputDraft.modelAuthorityTicket, inputDraft.runContext)) return null
    const { draft, runContext, submittedModelId, submittedModel } = inputDraft
    const presentation = createRunPresentationScope(runContext)
    const route = selectRunRouteForDraft(draft, submittedModelId, submittedModel)
    const activeRunKind = resolveStudioSubmittedDraftActiveRunKind(route.kind, draft.mode, {
      ...(isCodevalancheAgentDefaultRunChoice(draft.modelChoice) ? { modelChoice: draft.modelChoice } :
        submittedModelId !== undefined ? { selectedModelId: submittedModelId } : {}),
    })
    // The composer claims the admission key before preparing the run. That
    // key also identifies a replay while the native lifecycle is still loading.
    const sendKey = JSON.stringify([runContext.conversationKey, draft.id])
    const sameSend = pendingSends.has(sendKey)
    if (!inputDraft.originatesFromQueueDrain && sameSend) return null
    if (activeStudioRunRegistry.hasBlocking({ conversationKey: runContext.conversationKey, kind: activeRunKind })) {
      // SOL-24n 0019: the same send again is already running -- nothing to refuse, nothing to give back.
      // RETIRED HERE: it read "This conversation is already running" and put the words that were
      // already sent back in the box, one press away from sending them twice.
      if (sameSend) return null
      presentation.setError(formatStudioActiveRunConflictMessage(activeRunKind))
      if (!inputDraft.originatesFromQueueDrain) restoreSubmittedDraftToComposer(draft, runContext)
      return null
    }
    if (activeConversationKeyRef.current === runContext.conversationKey ||
      (!runContext.presentationReleased && activeConversationKeyRef.current === runContext.presentationConversationKey)) adoptActiveRunContext(runContext)
    if (route.kind === "desktop-protocol") {
      // A queue drain can carry the same key. Each attempt releases its own claim.
      pendingSends.set(sendKey, (pendingSends.get(sendKey) ?? 0) + 1)
      return {
        sendKey,
        presentation,
        options: {
          isPermissionPolicyCurrent: inputDraft.isPermissionPolicyCurrent,
          activeRunKind,
          activeGoalOverride: inputDraft.activeGoalOverride,
          ensureSubmittedConversationRoute: inputDraft.ensureSubmittedConversationRoute,
          modelAuthorityTicket: inputDraft.modelAuthorityTicket,
          initialStartAttempt: inputDraft.initialStartAttempt,
          originatesFromQueueDrain: inputDraft.originatesFromQueueDrain,
        },
      }
    }
    if (route.kind === "blocked") {
      presentation.setError(route.message)
      if (!inputDraft.originatesFromQueueDrain) restoreSubmittedDraftToComposer(draft, runContext)
      return null
    }
    return null
  }
  /** The started run releases its send's claim when it settles, and answers `onSubmittedRunSettled`. */
  function trackPendingSend(admitted: AdmittedChatDraft, run: Promise<void>, onSubmittedRunSettled?: () => void) {
    const { sendKey, presentation } = admitted
    const markSettled = () => {
      const pending = pendingSends.get(sendKey) ?? 0
      if (pending > 1) pendingSends.set(sendKey, pending - 1)
      else pendingSends.delete(sendKey)
    }
    void Promise.resolve(run).then(markSettled, markSettled)
    if (onSubmittedRunSettled) {
      void run.then(onSubmittedRunSettled, (error: unknown) => {
        presentation.setError(error instanceof Error ? error.message : studioT("studio.start.couldNotStartTask"))
        onSubmittedRunSettled()
      })
    }
  }
  /** A queue drain and the preview annotations: the same two pieces as Send, in one call. */
  function runMaterializedChatDraft(inputDraft: MaterializedChatDraftRun): boolean {
    const admitted = admitMaterializedChatDraft(inputDraft)
    if (!admitted) return false
    trackPendingSend(admitted, runCodevalancheDesktopAgentProtocolDraft(inputDraft.draft, inputDraft.runContext, admitted.options),
      inputDraft.onSubmittedRunSettled)
    return true
  }
  return { submitDraftAfterPermission, runMaterializedChatDraft }
}
function prepareExistingConversationSubmission(
  draft: StudioChatRunPromptDraft,
  renderedRunContext: StudioAgentRunContext,
  workspaceId: string,
): AgentChatMaterializedDraft {
  const submittedConversationId = draft.conversationId?.trim()
  return {
    draft: isCodevalancheAgentDefaultRunChoice(draft.modelChoice) ? structuredClone(draft) : draft,
    runContext: !submittedConversationId || renderedRunContext.conversationId === submittedConversationId
      ? renderedRunContext
      : {
          ...renderedRunContext,
          conversationId: submittedConversationId,
          conversationKey: buildStudioChatConversationKey(workspaceId, submittedConversationId),
        },
  }
}

type PendingSends = Map<string, number>
const startedSendsByOwner = new WeakMap<object, PendingSends>()
function readStartedSends(owner: object): PendingSends {
  let sends = startedSendsByOwner.get(owner)
  if (!sends) startedSendsByOwner.set(owner, sends = new Map())
  return sends
}
