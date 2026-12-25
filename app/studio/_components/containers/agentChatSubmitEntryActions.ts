import { openPageTurn, pageTurnData } from "@/lib/desktop/codevalancheOpenPage.ts"
import { buildCodevalancheStudioSteerMessageId } from "./codevalancheStudioSteerSegments.ts"
import { buildGithubTaskSubmission } from "../githubTaskSubmission.ts"
import type { FormEvent } from "react"
import type { StudioChatFormPreparation, StudioChatSubmissionContext } from "../codevalancheStudioChatPanelProps"
import type { StudioChatPendingAttachment, StudioChatPromptDraft, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheComposerFastModeSubmission } from "../codevalancheComposerFastModeBinding.ts"
import type { CodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission.ts"
import type { CodevalancheComposerSteerAttempt, CodevalancheComposerSteerDelivery } from "@/lib/ai/codevalancheComposerFollowUpContract"
import type { AgentChatContainerProps } from "./AgentChatContainer"
import type { StudioActiveRunRegistry, StudioRunAuthorityFence } from "./useStudioRunController"
import type { AgentChatFailedSendRetryMarkers } from "./agentChatFailedSendRetryMarker"
import type { AgentChatMaterializingDrafts } from "./agentChatMaterializingFollowUp.ts"
import type { AgentChatLostFollowUpSend } from "./agentChatLostFollowUps.ts"
import { readAgentChatPersonStops, returnAgentChatFollowUp } from "./agentChatReturnedFollowUp.ts"
import type { AgentChatComposerStopTarget } from "./agentChatStopRunActions"
import { createRequestId } from "../../../../lib/observability/requestId.ts"
import { createCodevalancheStudioMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { isCodevalancheDesktopAgentRunLiveStatus } from "./codevalancheDesktopAgentRunStorage"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"
import { withoutCodevalancheStudioProjectFolders } from "../codevalancheStudioOwnFolderContext.ts"
import { hasCurrentCodevalancheStudioNativePermission } from "../codevalancheStudioComposerSubmitGate.ts"
import { CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE } from "../codevalancheStudioComposerFollowUpNoticeModel"
import { resolveCodevalancheComposerFollowUpBehaviorForMessage, resolveCodevalancheComposerSteerAttempt } from "@/lib/ai/codevalancheComposerFollowUpContract"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { resolveCodevalancheComposerFastModeSubmissionForModel } from "../codevalancheComposerFastModeBinding.ts"
import { buildStudioChatPromptDraftId } from "./studioComposerDraftStorage"
import { countAgentChatPendingQueuedPrompts, countAgentChatRunnableQueuedPrompts } from "./agentChatQueueAuthorityClient"
import { buildAgentChatFailedAttachmentsRefusal, buildAgentChatSubmitDraftPlan } from "./agentChatSubmitDraftPlan"
import { holdAgentChatSubmissionHandover, type AgentChatSubmitSlots } from "./agentChatSubmitAdmissionActions"
import { formatStudioActiveRunConflictMessage } from "./agentChatCommandAndRunHelpers.ts"
import { CODEVALANCHE_STUDIO_STEER_TAKEN_OVER } from "../codevalancheStudioMidRunMessageModel"
import { planAgentChatFollowUpAfterSteer, planAgentChatFollowUpSubmit, type AgentChatFollowUpQueueReason, type AgentChatFollowUpSubmitPlan } from "./agentChatFollowUpSubmitPlan"
import { releaseAgentChatSubmittedAttachments, selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments"
import { hasQueuedAgentChatFollowUp, reserveAgentChatFollowUpHandover } from "./agentChatFollowUpQueueActions"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { AgentChatComposerRunTarget } from "./agentChatRunActivity.ts"
import { createAgentChatSteerPresentation, type AgentChatSteerPresentation } from "./agentChatSteerPresentation"
import type { AgentChatComposerSteerAttemptsByConversation } from "./agentChatComposerSteerReceiptState"
import { appendCodevalancheFigmaContextPrompt, splitCodevalancheFigmaContextPrompt, type CodevalancheFigmaContext } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { readCodevalancheStudioFigmaComposerContext, resetCodevalancheStudioFigmaContextDismissal } from "../codevalancheStudioFigmaContextStore.ts"
import * as steerFiles from "./agentChatSteerFiles"
import {
  buildAgentChatSteerRecheckKey, forgetAgentChatSteerRecheck, scheduleAgentChatSteerRecheck, type AgentChatSteerRecheckSchedule,
} from "./agentChatSteerAutoRecheck"

type ComposerDraft = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type FollowUpActions = ReturnType<typeof import("./agentChatFollowUpQueueActions").createAgentChatFollowUpQueueActions>
type PreviewActions = ReturnType<typeof import("./agentChatPreviewAnnotationActions").createAgentChatPreviewAnnotationActions>
type SubmitAdmission = ReturnType<typeof import("./agentChatSubmitAdmissionActions").createAgentChatSubmitAdmissionActions>
type ModelSelection = ReturnType<typeof import("./agentChatModelSelectionActions").createAgentChatModelSelectionResolvers>
type NativeDiscovery = ReturnType<typeof import("./useAgentChatNativePermissionState").useAgentChatNativePermissionDiscovery>["permissionDiscovery"]
type AnnotationChips = ReturnType<typeof import("./useStudioAnnotationChips").useStudioAnnotationChips>
type FollowUpCapability = ReturnType<typeof import("../useCodevalancheComposerFollowUpBehavior").useCodevalancheComposerFollowUpBehavior>
/** Unconfirmed steers the person deleted: a check still on its way then neither queues the message nor shows it again. */
const discardedSteers = new Set<string>()
/** What a message was sent with, kept while its delivery is unknown. */
type SteerSentWith = Pick<StudioChatPromptDraft, "executionContext" | "nativePermission"> & { fastModeSubmission: CodevalancheComposerFastModeSubmission | null; capturedAt?: string; stopsAtSend: number }
type SubmitDecision = {
  steer?: { runId: string; steerId: string }
  route: "steer" | "queue" | "run"
  steerHandover?: ReturnType<typeof reserveAgentChatFollowUpHandover>
}

type Ports = {
  input: Partial<Pick<AgentChatContainerProps, "selectedWorkspace">> & Pick<AgentChatContainerProps, "conversationId" | "setError" | "readOnlyReason">
  isEditingQueuedPrompt?: () => boolean
  /** Informational only since B3: recovery never holds a submit. */
  isSteerOutboxRecovering?: () => boolean
  /**
   * B2/B13: the steered message's entry, line and box, bound to its own
   * conversation. Given whole by narrow tests; built from the four ports
   * below in the container; absent, the box is driven through `dispatch`.
   */
  steerPresentation?: AgentChatSteerPresentation
  getConversationChatState?: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation?: (conversationKey: string, action: import("@/app/studio/_state/studioReducer").StudioAction) => void
  patchStoredComposerDraft?: ComposerDraft["patchStoredComposerDraft"]
  activeConversationKeyRef?: { current: string }
  setComposerSteerAttemptsByConversation?: (update: (current: AgentChatComposerSteerAttemptsByConversation) => AgentChatComposerSteerAttemptsByConversation) => void
  selectedHarnessId: string | null
  nativePermission: CodevalancheNativePermission | null
  readNativePermissionForSubmit?: () => CodevalancheNativePermission | null
  permissionDiscovery: NativeDiscovery
  captureCurrentModelAuthorityTicket: StudioRunAuthorityFence["captureCurrentModelAuthorityTicket"]
  isModelAuthorityTicketCurrent: StudioRunAuthorityFence["isModelAuthorityTicketCurrent"]
  materializingDraftsRef: { current: AgentChatMaterializingDrafts }
  activeConversationKey: string
  chatInputRef: { current: HTMLTextAreaElement | null }
  chat: StudioChatState
  queueFollowUpForMaterializingConversation: FollowUpActions["queueFollowUpForMaterializingConversation"]
  isSubmittingRef: { current: AgentChatSubmitSlots }
  annotationChips: Pick<AnnotationChips, "chips">
  submitAnnotatedComposerTurn: PreviewActions["submitAnnotatedComposerTurn"]
  agentChatRunActivity: { isRunning: boolean }
  readLiveRunModelBinding?: (runId: string) => {
    selectedModelId: string
    modelChoice: { harnessId?: string }
  } | undefined
  /** Whether this exact run is held by background work after its answer. */
  readRunHeldAfterAnswer?: (runId: string) => boolean
  dispatch: (action: import("@/app/studio/_state/studioReducer").StudioAction) => void
  patchActiveComposerDraft: ComposerDraft["patchActiveComposerDraft"]
  pendingSteerAttemptRef: { current: Map<string, CodevalancheComposerSteerAttempt> }
  steerRunningAgent: (attempt: CodevalancheComposerSteerAttempt, options?: { resend?: boolean; heldAfterAnswer?: boolean; steerChosenForThisMessage?: boolean }) => Promise<CodevalancheComposerSteerDelivery>
  /** Closes the saved record of a steered message the person deleted. */
  letGoOfSteer?: (attempt: CodevalancheComposerSteerAttempt) => void
  setStudioFeedbackToast: (toast: StudioFeedbackToastState) => void
  followUpCapability: FollowUpCapability
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "getServerRunId"> & Partial<Pick<StudioActiveRunRegistry, "isActive">>
  desktopAgentProjection: { runId?: string | null; status?: string; nativeRunStatus?: string } | null
  readQueuedPrompts: () => StudioChatRunPromptDraft[]
  queueHandOverChainRef: { current: Map<string, Promise<void>> }
  failedSendRetryMarkersRef: { current: AgentChatFailedSendRetryMarkers }
  resolveChatModelSelectionForSubmit: ModelSelection["resolveChatModelSelectionForSubmit"]
  getActiveComposerDraftWorkspaceRevision: ComposerDraft["getActiveComposerDraftWorkspaceRevision"]
  composerDraftRef: ComposerDraft["composerDraftRef"]
  queueFollowUpPrompt: FollowUpActions["queueFollowUpPrompt"]
  readUnconfirmedFollowUp: FollowUpActions["readUnconfirmedFollowUp"]
  primeSubmittedTurnAutoFollow: (source?: "voice") => void
  submitDraftAfterPermission: SubmitAdmission["submitDraftAfterPermission"]
  cancelSubmittedTurnAutoFollow: () => void
  /** The Figma file open beside the conversation, or null (none open, or its chip's × for this message). */
  readFigmaContext?: () => CodevalancheFigmaContext | null
  appendFigmaContext?: typeof appendCodevalancheFigmaContextPrompt
  /** The person's words of a sent message, without the Figma block the agent receives after them. */
  readPersonWords?: (message: string) => string
  /** Stop the live run (Stop pressed with words in the box where they cannot stop-and-redirect). */
  stopAgentRun?: (target?: AgentChatComposerStopTarget) => void
  hasPendingInitialStart?: () => boolean
  /** When the automatic re-check of an unconfirmed steer runs (tests drive it; the app waits). */
  scheduleSteerRecheck?: AgentChatSteerRecheckSchedule
  /**
   * n10-NATIV A1: what the app knows about this conversation's run NOW (not at the render this
   * handler was built in): whether it is live and its id, from this tab's registry or the run's
   * projection (a run another tab or a restart started is known only there).
   */
  readLiveRun?: (purpose?: "submit") => AgentChatComposerRunTarget
  /** How long a Steer message waits for a live run's id before it is queued (tests shorten it). */
  startingRunWaitMs?: number
}

/** n10-NATIV A1: how long a Steer message waits for the live run's id before it goes to the queue. */
const AGENT_CHAT_STARTING_RUN_WAIT_MS = 20_000
/**
 * Drumul zilei (28 Nov 2026): the wait used to look every 100 ms. It now looks when the
 * chat renders (it rebuilds these actions then: `createAgentChatSubmitEntryActions`),
 * plus once every 5 s in case a change reached no render, and once at its deadline.
 */
const STARTING_RUN_RECHECK_MS = 5_000
/**
 * One wait per conversation and authority: every message sent while the run's id is not known waits on the same
 * promise, so they go on in the order they were sent (promise reactions run in that order).
 */
const startingRunWaits = new Map<string, { promise: Promise<string | null>; check: () => void }>()
let liveRunCheckScheduled = false

/** Chat renders in one turn share a single check of the pending waits. */
function scheduleAgentChatLiveRunCheck(): void {
  if (liveRunCheckScheduled || startingRunWaits.size === 0) return
  liveRunCheckScheduled = true
  queueMicrotask(() => {
    liveRunCheckScheduled = false
    for (const wait of startingRunWaits.values()) wait.check()
  })
}

function waitForStartingRunId(waitKey: string, conversationKey: string, read: NonNullable<Ports["readLiveRun"]>, timeoutMs: number): Promise<string | null> {
  const current = startingRunWaits.get(waitKey)
  if (current) return current.promise
  let resolve!: (runId: string | null) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<string | null>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  const wait = { promise, check }
  const until = Date.now() + timeoutMs
  const stops = readAgentChatPersonStops(conversationKey)
  let recheck: ReturnType<typeof setTimeout> | undefined
  const isPending = () => startingRunWaits.get(waitKey) === wait
  function release() {
    startingRunWaits.delete(waitKey)
    clearTimeout(recheck)
    clearTimeout(deadline)
  }
  function finish(runId: string | null) {
    release()
    resolve(runId)
  }
  function check() {
    if (!isPending()) return
    // Stop ended that turn: its id is of no use any more, and the message goes back to the person now, not at the deadline.
    if (readAgentChatPersonStops(conversationKey) !== stops) return finish(null)
    let live: AgentChatComposerRunTarget
    try { live = read("submit") } catch (error) {
      release()
      reject(error)
      return
    }
    const runId = live.runId?.trim() || null
    if (runId && live.isRunning) return finish(runId)
    if (!live.isRunning || live.finishing || Date.now() >= until) finish(null)
  }
  function safety() {
    check()
    if (isPending()) recheck = setTimeout(safety, STARTING_RUN_RECHECK_MS)
  }
  const deadline = setTimeout(check, Math.max(0, timeoutMs))
  startingRunWaits.set(waitKey, wait)
  safety()
  return promise
}

function sameExecutionContext(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b) return false
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

export function createAgentChatSubmitEntryActions(callerPorts: Ports) {
  // The chat builds these on every render: a Steer message waiting for the run's id looks again then.
  scheduleAgentChatLiveRunCheck()
  // Figma tab (22 Oct 2026): the context the composer chip shows rides after the words the agent receives.
  const ports: Ports = {
    readFigmaContext: () => readCodevalancheStudioFigmaComposerContext(callerPorts.input.conversationId ?? null)?.context ?? null,
    appendFigmaContext: appendCodevalancheFigmaContextPrompt,
    readPersonWords: (message) => splitCodevalancheFigmaContextPrompt(message).message,
    ...callerPorts,
  }
  const {
    input, isEditingQueuedPrompt, selectedHarnessId, nativePermission, permissionDiscovery, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, materializingDraftsRef, activeConversationKey, chatInputRef, chat,
    queueFollowUpForMaterializingConversation, isSubmittingRef, annotationChips,
    submitAnnotatedComposerTurn, agentChatRunActivity, dispatch, patchActiveComposerDraft,
    pendingSteerAttemptRef, steerRunningAgent, setStudioFeedbackToast, followUpCapability,
    activeStudioRunRegistry, desktopAgentProjection, readQueuedPrompts, queueHandOverChainRef,
    failedSendRetryMarkersRef, resolveChatModelSelectionForSubmit, getActiveComposerDraftWorkspaceRevision,
    composerDraftRef, queueFollowUpPrompt, primeSubmittedTurnAutoFollow,
    submitDraftAfterPermission, cancelSubmittedTurnAutoFollow,
  } = ports
  const steerPresentation = ports.steerPresentation ?? (ports.getConversationChatState && ports.dispatchChatActionForConversation
    && ports.patchStoredComposerDraft && ports.setComposerSteerAttemptsByConversation
    ? createAgentChatSteerPresentation({
      conversationKey: activeConversationKey, conversationId: input.conversationId,
      modelId: chat.pendingPrompt?.modelId ?? chat.selectedChatModelId ?? "", chatInputRef, activeConversationKeyRef: ports.activeConversationKeyRef,
      getConversationChatState: ports.getConversationChatState, dispatchChatActionForConversation: ports.dispatchChatActionForConversation,
      patchStoredComposerDraft: ports.patchStoredComposerDraft, setReceipts: ports.setComposerSteerAttemptsByConversation,
    })
    : undefined)
  function forgetPendingSteerAttempt(attempt: CodevalancheComposerSteerAttempt) {
    const current = pendingSteerAttemptRef.current.get(activeConversationKey)
    if (current?.runId === attempt.runId && current.messageId === attempt.messageId) pendingSteerAttemptRef.current.delete(activeConversationKey)
  }
  /**
   * A steered message's files leave the composer once the agent has them; on
   * a definite "not delivered" they stay, and the queue takes them with it.
   */
  function settleSteerFiles(attempt: CodevalancheComposerSteerAttempt, delivered: boolean) {
    const settled = steerFiles.settleAgentChatSteerFilesFor(attempt.messageId)
    if (!settled || !delivered) return
    letGoOfFiles(settled.conversationKey, settled.localIds)
  }
  function letGoOfFiles(conversationKey: string, localIds: readonly string[]) {
    const remove = { type: "chat/removePendingAttachments" as const, localIds: [...new Set(localIds)] }
    // The answer can come many seconds later (re-checks): this render's `chat`
    // is stale by then, and the person may be in another conversation. The
    // steered message's own conversation lets go of its files, and the saved
    // draft keeps whatever it holds NOW minus them.
    const stillHere = (ports.activeConversationKeyRef?.current ?? activeConversationKey) === conversationKey
    if (stillHere || !ports.dispatchChatActionForConversation) dispatch(remove)
    else ports.dispatchChatActionForConversation(conversationKey, remove)
    const released = releaseAgentChatSubmittedAttachments(stillHere ? composerDraftRef.current?.attachments ?? chat.pendingChatAttachments : chat.pendingChatAttachments,
      localIds.map((localId) => ({ localId })))
    if (released) patchActiveComposerDraft({ attachments: released })
  }
  /**
   * B1: a steer on its way holds this conversation's submit slot as a
   * HAND-OVER, like a message being handed to the queue (Q60): the next Enter
   * is its own message and goes through, and the runtime sends it after this
   * one, in order. RETIRED HERE: a plain token, so the second Enter returned
   * "busy" -- which every caller ignores -- and the message was dropped.
   */
  async function holdSteerHandOver<T>(send: () => Promise<T>): Promise<T> {
    const releaseSubmissionHandover = holdAgentChatSubmissionHandover(isSubmittingRef.current, activeConversationKey)
    try {
      return await send()
    } finally {
      releaseSubmissionHandover()
    }
  }
  function readSteerBox(): string {
    return steerPresentation ? steerPresentation.readPrompt() : chatInputRef.current?.value ?? ""
  }
  /** The box holds the person's words; a sent message may carry the Figma block after them. */
  function boxHolds(box: string, message: string): boolean {
    return box === message || box === (ports.readPersonWords?.(message) ?? message)
  }
  /** True when the words were in the box and left it. */
  function leaveBoxForSteer(message: string): boolean {
    if (steerPresentation) {
      const held = boxHolds(steerPresentation.readPrompt(), message)
      if (held) steerPresentation.clearPrompt()
      return held
    }
    if (!boxHolds(chatInputRef.current?.value ?? message, message)) return false
    dispatch({ type: "chat/setPrompt", prompt: "" })
    patchActiveComposerDraft({ body: "", pendingAdmissionKey: undefined })
    return true
  }
  /**
   * Words that left the box for the agent and were then neither taken nor queued go back to the box
   * of their own conversation, whatever is open by now; beside newer typing they are their own message.
   */
  function giveWordsBack(send: AgentChatLostFollowUpSend) {
    returnAgentChatFollowUp({
      conversationKey: activeConversationKey, box: readSteerBox(), send,
      boxFiles: (ports.getConversationChatState?.(activeConversationKey) ?? chat).pendingChatAttachments.map((file) => file.localId),
      words: ports.readPersonWords?.(send.sentMessage) ?? send.sentMessage,
      putInBox: (prompt) => {
        if (steerPresentation) { steerPresentation.restorePrompt(prompt); return }
        dispatch({ type: "chat/setPrompt", prompt })
        patchActiveComposerDraft({ body: prompt, pendingAdmissionKey: undefined })
      },
      releaseFiles: (localIds) => letGoOfFiles(activeConversationKey, localIds),
    })
  }
  /**
   * A steer nobody can confirm is never shown twice. With its bubble in the
   * conversation (owner mockup, 24 Oct 2026) it stays there, faded,
   * "Checking…", and is checked again by itself under the same identity
   * (agentChatSteerAutoRecheck.ts); once those checks are spent the bubble
   * offers Send again. RETIRED HERE: putting the words back into an empty box
   * and a red "unconfirmed" line with its toast. Without a bubble (no
   * presentation) B2 still holds: into an EMPTY box the words go back, and the
   * same words sent again resend the same identity.
   */
  function keepUnconfirmedSteerVisible(attempt: CodevalancheComposerSteerAttempt, sentWith?: SteerSentWith) {
    if (steerPresentation) {
      const key = buildAgentChatSteerRecheckKey(activeConversationKey, attempt)
      const checking = scheduleAgentChatSteerRecheck({
        key,
        schedule: ports.scheduleSteerRecheck,
        // Its own message, checked until it has an answer: one answered, or
        // sent again by hand, has its check taken back (forgetAgentChatSteerRecheck),
        // so a check that fires is still owed. RETIRED HERE: skipping it when
        // the composer's pending steer was no longer this one -- other words
        // sent meanwhile take that slot, and the bubble said "Checking…" for
        // good, with no Send again, its files held in the composer.
        check: () => { void retryUnconfirmedSteer(attempt, { automatic: true, sentWith }) },
      })
      steerPresentation.project(attempt, "unconfirmed", checking ? undefined : () => { void retryUnconfirmedSteer(attempt, { sentWith }) },
        undefined, undefined, checking ? undefined : () => discardUnconfirmedSteer(attempt))
      return
    }
    if (!readSteerBox().trim()) {
      // The person's words; with the same Figma file open, Enter rebuilds the same message.
      const words = ports.readPersonWords?.(attempt.message) ?? attempt.message
      dispatch({ type: "chat/setPrompt", prompt: words })
      patchActiveComposerDraft({ body: words, pendingAdmissionKey: undefined })
    }
  }
  /** Another window has the message: its row says to check the queue, and its files stay in the box, free again. */
  function showSteerTakenOver(attempt: CodevalancheComposerSteerAttempt): "refused" {
    forgetAgentChatSteerRecheck(buildAgentChatSteerRecheckKey(activeConversationKey, attempt))
    settleSteerFiles(attempt, false)
    steerPresentation?.project(attempt, "unconfirmed", CODEVALANCHE_STUDIO_STEER_TAKEN_OVER)
    forgetPendingSteerAttempt(attempt)
    return "refused"
  }
  /** Said to assistive technology; the bubble itself shows "Checking…". */
  function announceUnconfirmedSteer() {
    setStudioFeedbackToast({ kind: "error", message: CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE, presentation: "announcement" })
  }
  /**
   * Send again on an unconfirmed steer's bubble, or its automatic re-check:
   * the SAME words to the SAME run under the SAME identity, so a delivery that
   * did happen is answered "delivered" and never repeated. Only a definite
   * "not delivered" queues it, as it was sent: by then another conversation can
   * be open, whose permission is not this message's, and a queued message
   * without its own permission never starts.
   */
  async function retryUnconfirmedSteer(
    attempt: CodevalancheComposerSteerAttempt,
    options?: { automatic?: boolean; sentWith?: SteerSentWith },
  ): Promise<"accepted" | "refused"> {
    const recheckKey = buildAgentChatSteerRecheckKey(activeConversationKey, attempt)
    const stopsNow = readAgentChatPersonStops(activeConversationKey)
    // Send again pressed after a Stop is a new wish: only a Stop after it counts.
    const sent = options?.automatic ? options.sentWith
      : { fastModeSubmission: null, ...options?.sentWith, stopsAtSend: stopsNow }
    // Sent again by hand: the bubble goes back to "on its way", and a later
    // unknown answer starts a fresh round of checks.
    if (!options?.automatic) {
      forgetAgentChatSteerRecheck(recheckKey)
      steerPresentation?.project(attempt, "sending")
    }
    const delivery = await holdSteerHandOver(() => steerRunningAgent(attempt, { resend: true }))
    if (delivery === "taken_over" && steerPresentation) return showSteerTakenOver(attempt)
    const after = planAgentChatFollowUpAfterSteer(delivery)
    if (after.kind === "accepted") {
      forgetAgentChatSteerRecheck(recheckKey)
      settleSteerFiles(attempt, true)
      steerPresentation?.project(attempt, "delivered")
      forgetPendingSteerAttempt(attempt)
      return "accepted"
    }
    if (discardedSteers.has(recheckKey)) return "refused"
    if (after.kind === "keep_visible") {
      if (steerPresentation) keepUnconfirmedSteerVisible(attempt, sent)
      if (!options?.automatic) announceUnconfirmedSteer()
      return "refused"
    }
    forgetAgentChatSteerRecheck(recheckKey)
    const fileIds = steerFiles.readAgentChatSteerFilesFor(attempt.messageId)
    settleSteerFiles(attempt, false)
    forgetPendingSteerAttempt(attempt)
    let standing = true
    const takeOffScreen = () => {
      if (standing) steerPresentation?.project(attempt, "withdrawn")
      standing = false
    }
    return await queueFollowUpPrompt(after.reason, attempt.message, sent?.fastModeSubmission ?? null, sent?.capturedAt, sent?.executionContext, undefined, sent?.nativePermission,
      undefined, undefined, undefined, { stopsAtSend: sent?.stopsAtSend ?? stopsNow, fileIds, takeOffScreen }).finally(takeOffScreen)
  }
  /** Delete on an unconfirmed steer's bubble: the bubble, its files and its saved record go; nothing is sent. */
  function discardUnconfirmedSteer(attempt: CodevalancheComposerSteerAttempt): void {
    const recheckKey = buildAgentChatSteerRecheckKey(activeConversationKey, attempt)
    discardedSteers.add(recheckKey)
    forgetAgentChatSteerRecheck(recheckKey)
    ports.letGoOfSteer?.(attempt)
    settleSteerFiles(attempt, true)
    steerPresentation?.project(attempt, "withdrawn")
    forgetPendingSteerAttempt(attempt)
  }
  function readSendAttachments(isRunning: boolean) {
    const current = ports.getConversationChatState?.(activeConversationKey) ?? chat
    const steeringFiles = steerFiles.readAgentChatSteerFilesInFlight(activeConversationKey)
    return selectAgentChatFollowUpAttachments({
      // The submitted draft keeps custody of its files until settlement clears it.
      isRunning: isRunning || current.isRunningAgent,
      pendingChatAttachments: current.pendingChatAttachments,
      runningPrompt: current.pendingPrompt,
    }).filter((file) => !steeringFiles.has(file.localId))
  }
  /** The same conditions the redirect below needs, read before anything is sent. */
  function canRedirectThisMessage(submissionContext: import("../codevalancheStudioChatPanelProps").StudioChatSubmissionContext, runId: string | null): boolean {
    if (submissionContext.githubTaskContext || isEditingQueuedPrompt?.() || annotationChips.chips.length > 0) return false
    if (materializingDraftsRef.current.get(activeConversationKey)) return false
    if (!runId) return false
    const files = readSendAttachments(true)
    if (buildAgentChatFailedAttachmentsRefusal(files) || steerFiles.selectAgentChatSteerMaterials(selectedHarnessId, files) === null) return false
    return steerFiles.canAgentChatStopAndRedirect({ harnessId: selectedHarnessId, isRunning: true,
      steerSupported: followUpCapability.steerSupported === true, message: chatInputRef.current?.value ?? chat.agentPrompt })
  }
  // Where an accepted message went, for a caller that tells the person (voice mode).
  async function handleRunAgentLoop(
    prepareForm: StudioChatFormPreparation | null,
    event: FormEvent<HTMLFormElement>,
    fastModeSubmission: CodevalancheComposerFastModeSubmission | null = null,
    submissionContext?: StudioChatSubmissionContext,
  ): Promise<"accepted" | "busy" | "refused"> {
    if (prepareForm) {
      let prepared: ReturnType<StudioChatFormPreparation>
      try {
        prepared = prepareForm(event)
      } catch {
        // React does not await this handler. Keep the draft and cancel the native navigation.
        event.preventDefault()
        input.setError(createCodevalancheStudioMessage("studio.start.couldNotStartTask"))
        return "refused"
      }
      if (!prepared) return "refused"
      fastModeSubmission = prepared.fastMode
      submissionContext = prepared.context
    }
    const decision: SubmitDecision = { route: "run" }
    let outcome: "accepted" | "busy" | "refused" | undefined
    // Words out of the box that nobody holds yet: not the agent, the queue, a bubble or a started run.
    let wordsInHand: AgentChatLostFollowUpSend | null = null
    // A bubble the agent did not take leaves the screen once: when what takes its place is drawn, or when nothing will.
    let standing: CodevalancheComposerSteerAttempt | null = null
    const takeOffScreen = () => {
      if (standing) steerPresentation?.project(standing, "withdrawn")
      standing = null
    }
    const stopsAtSend = readAgentChatPersonStops(activeConversationKey)
    try {
      event.preventDefault()
      const redirect = submissionContext?.redirect === true
      let redirectTarget: AgentChatComposerStopTarget | undefined
      const runAtStop = redirect ? ports.readLiveRun?.() : undefined
      if (redirect && (agentChatRunActivity.isRunning || runAtStop?.isRunning)) {
        const pending = ports.hasPendingInitialStart?.()
        const renderedRunId = !(pending && input.conversationId === "draft-new")
          && isCodevalancheDesktopAgentRunLiveStatus(desktopAgentProjection?.nativeRunStatus ?? desktopAgentProjection?.status) ? desktopAgentProjection?.runId : null
        const runId = renderedRunId ?? (pending ? null : runAtStop ? runAtStop.runId :
          activeStudioRunRegistry.getServerRunId(activeConversationKey) ?? desktopAgentProjection?.runId)
        if (runId) {
          const pressedAt = Date.parse(submissionContext?.stopPressedAt ?? submissionContext?.capturedAt ?? "")
          redirectTarget = { runId, pressedAtMs: Number.isFinite(pressedAt) ? pressedAt : Date.now(), requestId: createRequestId() }
        }
      }
      const sendPermission = structuredClone(ports.readNativePermissionForSubmit
        ? ports.readNativePermissionForSubmit() : nativePermission)
      // The Figma file open beside the conversation rides after the words the
      // agent receives; the composer box and its draft keep the words alone.
      const figmaContext = ports.readFigmaContext?.() ?? null
      let artifactData = ""
      const withFigma = (message: string) => (ports.appendFigmaContext?.(message, figmaContext) ?? message) + (message.trim() ? artifactData : "")
      if (input.readOnlyReason) return (outcome = "refused")
      // Stop (or Esc) with words in the box asked to stop the turn and send them
      // as the next one. Where THIS message cannot go that way (a file still
      // uploading or failed, no run id yet, annotation chips, a queued message
      // being edited, a GitHub task), Stop only stops: the run stops and the
      // words stay in the box. RETIRED HERE: the words went their usual way
      // (queued, or steered into the turn) and the run kept going after Stop.
      if (submissionContext?.redirect === true && ports.stopAgentRun && !canRedirectThisMessage(submissionContext, redirectTarget?.runId ?? null)) {
        ports.stopAgentRun(redirectTarget)
        return (outcome = "refused")
      }
      // B3: RETIRED HERE -- "busy" while the steer outbox reconciled older
      // intents. That was a silent drop (the caller ignores "busy"), on every run
      // change; a steer sent now waits behind recovery in its run's line instead.
      const executionContext = (submissionContext as (typeof submissionContext & {
        executionContext?: StudioChatPromptDraft["executionContext"]
      }))?.executionContext ?? composerDraftRef.current?.executionContext
      // SOL-24n 0034 (candidate B, D18 rounds 7/8/15/16): writing the box's own execution context back
      // counted as an edit of the box. A second click of the same send did it while the first send was
      // starting, so the first send no longer recognised the box as its words and never emptied it.
      const ownContext = composerDraftRef.current?.executionContext
      if (executionContext && !sameExecutionContext(executionContext, ownContext)
        && (ownContext || withoutCodevalancheStudioProjectFolders(executionContext, input.selectedWorkspace))) {
        patchActiveComposerDraft({ executionContext })
      }
      // Voice, programmatic form resubmits and retained callbacks share this
      // entry point; a disabled Send button alone cannot own admission.
      const isPermissionPolicyCurrent = () => hasCurrentCodevalancheStudioNativePermission({
        harnessId: selectedHarnessId, permission: sendPermission, policyReady: permissionDiscovery.isPolicyCurrent(),
      })
      if (!isPermissionPolicyCurrent()) return (outcome = "refused")
      const modelAuthorityTicket = captureCurrentModelAuthorityTicket()
      if (!modelAuthorityTicket) return (outcome = "refused")
      const prepare = openPageTurn(input.selectedWorkspace?.id, input.conversationId)
      if (prepare) {
        const original = chatInputRef.current?.value ?? chat.agentPrompt
        try { artifactData = "\n\n" + pageTurnData(await prepare()) }
        catch { return (outcome = "refused") }
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket) || !isPermissionPolicyCurrent()
          || original !== (chatInputRef.current?.value ?? chat.agentPrompt)
          || (ports.activeConversationKeyRef?.current ?? activeConversationKey) !== activeConversationKey) return (outcome = "refused")
      }
      // New task is being turned into the conversation its first message runs
      // in (or has been, and the Studio has not moved there yet): this message
      // belongs to that conversation, so it waits for it and is queued there
      // (lane L2-A, round 6). RETIRED HERE: "busy" for it — the words stayed in
      // New task's box, which the conversation's creation then cleared, and
      // nothing was sent or said (probe flow 1); and, just after the creation,
      // a send that started a SECOND new conversation of its own.
      const materializing = materializingDraftsRef.current.get(activeConversationKey)
      const heldMessage = materializing ? chatInputRef.current?.value ?? chat.agentPrompt : ""
      if (materializing && heldMessage.trim()) {
        // Checked before the box is emptied: a file that failed holds the whole message, as below.
        const failedFile = buildAgentChatFailedAttachmentsRefusal(readSendAttachments(true))
        if (failedFile) {
          input.setError(failedFile)
          return (outcome = "refused")
        }
        decision.route = "queue"
        return (outcome = await queueFollowUpForMaterializingConversation(
          materializing, withFigma(heldMessage), fastModeSubmission, submissionContext?.capturedAt, executionContext, submissionContext?.githubTaskContext, sendPermission,
        ))
      }
      // Q60 (lane MB): a message sent while an earlier one is still being handed
      // to the queue is its own message and waits its turn behind it. RETIRED
      // HERE: "busy" for it, which left the words in the box for the next
      // keystrokes to extend -- two messages, one row.
      // T02 review (17 Dec 2026): what still answers "busy" here is the SAME send
      // pressed again (SOL-24n 0019). A new turn's words stay in the box until its
      // run registers (`before-admission` clear), and these two windows end before
      // that: the admission token while the start is prepared (Send shows its
      // spinner), and the run not yet registered. Holding them would send those
      // words twice. Other words typed meanwhile are not cleared with it: they stay.
      if (isSubmittingRef.current.get(activeConversationKey)?.admissionToken) return (outcome = "busy")
      // The created conversation can be visible before its first native run is registered.
      if (!agentChatRunActivity.isRunning && ports.hasPendingInitialStart?.()) return (outcome = "busy")
      // Edit is an explicit destination; the default preference is for NEW messages.
      // The edited row carries the Figma file open now, after the words, as a
      // new message does. RETIRED HERE: the box went to the row as it was, so an
      // edit made with the Figma block removed from the box lost the file.
      if (isEditingQueuedPrompt?.()) {
        decision.route = "queue"
        return (outcome = await queueFollowUpPrompt("run_live", withFigma(chatInputRef.current?.value ?? chat.agentPrompt),
          fastModeSubmission, submissionContext?.capturedAt, executionContext, submissionContext?.githubTaskContext, sendPermission))
      }
      // Annotation chips make this send ONE new turn carrying the message and
      // every chip. Never a steer: the element context and the pictures have to
      // reach the agent with the words.
      if (annotationChips.chips.length > 0) {
        return (outcome = await submitAnnotatedComposerTurn({
          executionContext,
          message: chatInputRef.current?.value ?? chat.agentPrompt,
          githubTaskContext: submissionContext?.githubTaskContext,
          figmaContext,
          modelAuthorityTicket,
          isPermissionPolicyCurrent,
          onConversationMaterialized: submissionContext?.onConversationMaterialized,
        }))
      }
      const liveAgentPrompt = chatInputRef.current?.value ?? chat.agentPrompt
      const sentPrompt = withFigma(liveAgentPrompt)
      const sentWith: SteerSentWith = { fastModeSubmission, capturedAt: submissionContext?.capturedAt, executionContext, nativePermission: sendPermission, stopsAtSend }
      const holdWords = (attachments: readonly StudioChatPendingAttachment[]): AgentChatLostFollowUpSend => ({
        sentMessage: sentPrompt, reason: "run_live", retryOf: null, fastModeSubmission, capturedAt: submissionContext?.capturedAt,
        executionContext, githubTaskContext: submissionContext?.githubTaskContext, nativePermission: sendPermission, attachments,
      })
      const submitChat = sentPrompt !== chat.agentPrompt
        ? { ...chat, agentPrompt: sentPrompt }
        : chat
      if (liveAgentPrompt !== chat.agentPrompt) {
        dispatch({ type: "chat/setPrompt", prompt: liveAgentPrompt })
        patchActiveComposerDraft({ body: liveAgentPrompt, pendingAdmissionKey: undefined })
      }
      if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return (outcome = "refused")
      const retryDraft = composerDraftRef.current
      const retryAdmittedRunId = retryDraft?.body === liveAgentPrompt && retryDraft.pendingAdmissionKey
        ? retryDraft.retryAdmittedRunId : undefined
      // A drained queue can still have the receipt. Match the payload the queue will reuse.
      const pendingEnqueue = ports.readUnconfirmedFollowUp?.()
      const replayEnqueue = !!pendingEnqueue && pendingEnqueue.body === buildGithubTaskSubmission(sentPrompt, submissionContext?.githubTaskContext).body
      // The box can still show the safety copy of the message this conversation is starting with
      // (the person left, then came back): unedited, it is that same message and not a second one.
      const alreadyOnItsWay = agentChatRunActivity.isRunning && !retryAdmittedRunId && !!retryDraft?.pendingAdmissionReceipt
        && retryDraft.body === liveAgentPrompt && retryDraft.pendingAdmissionKey === chat.pendingPrompt?.id
      if ((retryAdmittedRunId || replayEnqueue || alreadyOnItsWay) && redirect) {
        ports.stopAgentRun?.(redirectTarget)
        return (outcome = "refused")
      }
      if (alreadyOnItsWay) return (outcome = "refused")
      // Decide the destination once, before a new steer or direct start.
      // A STEER NOBODY COULD CONFIRM, SENT AGAIN (lane L2-A, round 5). The same
      // words go to the SAME run under the SAME identity, whether or not that run
      // is still going: the harness keeps a record per run and identity, so a
      // delivery that did happen is answered "delivered" and never repeated.
      // Only its definite "not delivered" lets the words go out as a new message.
      //
      // RETIRED HERE: forgetting the unconfirmed attempt as soon as no run was
      // going, which sent the same words again as a NEW run — twice, when the
      // first delivery had in fact reached the agent.
      const pendingSteer = pendingSteerAttemptRef.current.get(activeConversationKey)
      // A receipt still in flight belongs to the submitted draft. The box can
      // already hold a new edit with exactly the same words. Bubble retries
      // still use retryUnconfirmedSteer with the original operation id.
      const contentIntent = steerPresentation ? composerDraftRef.current?.contentIntent : undefined
      const unconfirmedSteer = pendingSteer?.contentIntent && contentIntent && pendingSteer.contentIntent !== contentIntent
        ? null : pendingSteer ?? null
      if (!retryAdmittedRunId && unconfirmedSteer && unconfirmedSteer.message === sentPrompt) {
        if (leaveBoxForSteer(sentPrompt)) {
          const own = steerFiles.readAgentChatSteerFilesFor(unconfirmedSteer.messageId)
          wordsInHand = holdWords((ports.getConversationChatState?.(activeConversationKey) ?? chat).pendingChatAttachments.filter((file) => own.includes(file.localId)))
        }
        const recheckKey = buildAgentChatSteerRecheckKey(activeConversationKey, unconfirmedSteer)
        forgetAgentChatSteerRecheck(recheckKey)
        steerPresentation?.project(unconfirmedSteer, "sending")
        const resent = await holdSteerHandOver(() => steerRunningAgent(unconfirmedSteer, { resend: true }))
        if (resent === "taken_over" && steerPresentation) return (outcome = showSteerTakenOver(unconfirmedSteer))
        const afterResend = planAgentChatFollowUpAfterSteer(resent)
        if (afterResend.kind === "accepted") {
          forgetAgentChatSteerRecheck(recheckKey)
          settleSteerFiles(unconfirmedSteer, true)
          steerPresentation?.project(unconfirmedSteer, "delivered")
          forgetPendingSteerAttempt(unconfirmedSteer)
          decision.route = "steer"
          const steerId = buildCodevalancheStudioSteerMessageId(unconfirmedSteer.runId, unconfirmedSteer.messageId)
          if (steerId) decision.steer = { runId: unconfirmedSteer.runId, steerId }
          return (outcome = "accepted")
        }
        if (afterResend.kind === "keep_visible") {
          keepUnconfirmedSteerVisible(unconfirmedSteer, sentWith)
          wordsInHand = null
          if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) announceUnconfirmedSteer()
          return (outcome = "refused")
        }
        forgetAgentChatSteerRecheck(recheckKey)
        settleSteerFiles(unconfirmedSteer, false)
        steerPresentation?.project(unconfirmedSteer, "withdrawn")
        forgetPendingSteerAttempt(unconfirmedSteer)
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return (outcome = "refused")
      } else if (!retryAdmittedRunId && unconfirmedSteer) {
        // Different words: a new message, not a resend of the unconfirmed one.
        // That one keeps its bubble and its own checks (keepUnconfirmedSteerVisible).
        forgetPendingSteerAttempt(unconfirmedSteer)
      }
      const liveRun = ports.readLiveRun?.(redirect ? undefined : "submit")
      const isRunning = redirectTarget ? true : liveRun?.isRunning ?? agentChatRunActivity.isRunning
      const messageAttachments = readSendAttachments(isRunning)
      // A file that could not be uploaded holds the whole message -- Steer, queue
      // or run -- with its words and files kept in the composer: sending the words
      // and leaving the red chip behind is what reached the agent without the
      // owner's images (9 Oct 2026).
      const failedAttachmentsRefusal = buildAgentChatFailedAttachmentsRefusal(messageAttachments)
      if (failedAttachmentsRefusal) {
        input.setError(failedAttachmentsRefusal)
        return (outcome = "refused")
      }
      let queuedRows = readQueuedPrompts()
      let handingOver = hasQueuedAgentChatFollowUp(queueHandOverChainRef.current, activeConversationKey) ? 1 : 0
      let liveRunId = redirect ? redirectTarget?.runId ?? null : liveRun ? liveRun.runId : isRunning
        ? activeStudioRunRegistry.getServerRunId(activeConversationKey) ?? desktopAgentProjection?.runId ?? null
        : null
      const hasQueuedRunInFlight = () => queuedRows.some((row) => row.queueDelivery?.state === "sending" || row.queueDelivery?.state === "sent")
      const retryAdmittedSend = Boolean(retryAdmittedRunId)
      // The engine already owns these words. An occupied conversation can delay this retry,
      // but it cannot turn the original command into a new queue or steer submission.
      if (retryAdmittedSend && (activeStudioRunRegistry.isActive?.(activeConversationKey) !== false || hasQueuedRunInFlight()
        || (isRunning && liveRunId !== retryAdmittedRunId))) {
        input.setError(formatStudioActiveRunConflictMessage("exclusive"))
        return (outcome = "busy")
      }
      // The files ride the steer where the harness takes them; null keeps them with the message in the queue.
      const liveModelBinding = liveRunId ? ports.readLiveRunModelBinding?.(liveRunId) : undefined
      const steerMaterials = steerFiles.selectAgentChatSteerMaterials(liveModelBinding?.modelChoice.harnessId ?? selectedHarnessId, messageAttachments)
      // Ctrl+Enter during a run: the other of Steer and Queue, for this message only (drumul zilei, 28 Nov 2026).
      // The tab still owns this finished request. Queue once while it releases
      // the conversation, without steering or waiting for a new id on that run.
      const followUpBehavior = liveRun?.finishing ? "queue"
        : resolveCodevalancheComposerFollowUpBehaviorForMessage(followUpCapability, submissionContext?.followUpAlternate === true)
      const planFollowUp = (): AgentChatFollowUpSubmitPlan => retryAdmittedSend ? { kind: "run" } : planAgentChatFollowUpSubmit({
        isRunning,
        runId: liveRunId,
        followUpBehavior,
        // A message still being handed to the queue is already waiting: nothing
        // sent after it may run ahead of it (Q60).
        pendingQueuedPromptCount: countAgentChatPendingQueuedPrompts(queuedRows) + handingOver,
        // B6/B10: only rows that will run by themselves keep this message behind
        // them; a queue paused by Stop (or failed) waits for Resume/Retry instead.
        runnableQueuedPromptCount: countAgentChatRunnableQueuedPrompts(queuedRows) + handingOver,
        queuedRunInFlight: hasQueuedRunInFlight(),
        hasMessage: liveAgentPrompt.trim().length > 0,
        // A session command (/compact, /clear) waits for the live turn (owner, 11 Oct 2026).
        message: sentPrompt,
        hasAttachments: Boolean(submissionContext?.githubTaskContext) || messageAttachments.some((attachment) => attachment.status !== "error"),
        // A GitHub task's context rides only a queued or new turn, never a steer.
        steerAttachmentsSupported: steerMaterials !== null && !submissionContext?.githubTaskContext,
        replayEnqueue,
        retryOfFailedSend: failedSendRetryMarkersRef.current.peek(activeConversationKey) !== null,
        // #77: a run held only by its background work takes a Queue message now.
        runHeldAfterAnswer: isRunning && !!liveRunId && ports.readRunHeldAfterAnswer?.(liveRunId) === true,
        steerSupported: followUpCapability.steerSupported === true,
        sameModelAsRun: Boolean(liveModelBinding?.selectedModelId ?? chat.pendingPrompt?.modelId)
          && (liveModelBinding?.selectedModelId ?? chat.pendingPrompt?.modelId) === chat.selectedChatModelId,
        // With an exact live binding, Steer always addresses that run. Queue
        // uses the next turn's selection, including its model and effort.
        selectedModelDiffersFromRun: !liveModelBinding && Boolean(chat.pendingPrompt?.modelId && chat.selectedChatModelId
          && chat.pendingPrompt.modelId !== chat.selectedChatModelId),
      })
      let followUpPlan = planFollowUp()
      // n10-NATIV A1 (Maintainer, 15 Nov 2026): Steer, a live run, and its id not known here yet (its first
      // seconds, or a run another tab or a restart started). As in Claude Code, the words go into THAT
      // run once it can take them: they show as sending, wait for the id, and are planned again. Only a
      // run whose id never comes (or that ends meanwhile) queues them, with the same reason as before.
      // RETIRED HERE: queued at once for the NEXT turn with no steer intent, and every later message of
      // the turn queued behind it (B6), so everything typed waited for the task to end.
      // Follow-ups share the earlier wait so neither live delivery nor a Queue
      // override can pass the message that's still waiting for the run id.
      const waitKey = JSON.stringify([activeConversationKey, modelAuthorityTicket.modelAuthorityIdentity, modelAuthorityTicket.modelAuthorityEpoch])
      const joinsWait = !replayEnqueue && followUpPlan.kind !== "run" && startingRunWaits.has(waitKey)
      if (((followUpPlan.kind === "queue" && followUpPlan.reason === "run_starting") || joinsWait)
        && ports.readLiveRun && submissionContext?.redirect !== true) {
        const waiting = { runId: "starting", message: sentPrompt, messageId: buildStudioChatPromptDraftId() }
        if (leaveBoxForSteer(sentPrompt)) wordsInHand = holdWords(messageAttachments)
        steerPresentation?.project(waiting, "sending", undefined, undefined, submissionContext?.capturedAt)
        const runId = await waitForStartingRunId(waitKey, activeConversationKey, ports.readLiveRun, ports.startingRunWaitMs ?? AGENT_CHAT_STARTING_RUN_WAIT_MS)
        standing = waiting
        // The person moved to another conversation meanwhile: the words go back to this one's box (`giveWordsBack`).
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return (outcome = "refused")
        // Replan every joined follow-up in turn, including when the run ends without an id.
        if (runId || joinsWait) {
          liveRunId = runId
          queuedRows = readQueuedPrompts()
          handingOver = hasQueuedAgentChatFollowUp(queueHandOverChainRef.current, activeConversationKey) ? 1 : 0
          followUpPlan = planFollowUp()
        }
      }
      // Stop (or Esc) with words in the box: stop the turn and send them as the
      // next one, in one step, whatever the Steer/Queue setting says -- the
      // person asked for it on this message. Where it cannot, the plan stands.
      const redirectNow = submissionContext?.redirect === true && Boolean(liveRunId) && !submissionContext?.githubTaskContext
        && steerMaterials !== null && steerFiles.canAgentChatStopAndRedirect({ harnessId: selectedHarnessId,
          isRunning, steerSupported: followUpCapability.steerSupported === true, message: liveAgentPrompt })
      if (redirectNow && liveRunId) followUpPlan = { kind: "steer", runId: liveRunId }
      let queueReason: AgentChatFollowUpQueueReason | null =
        followUpPlan.kind === "queue" ? followUpPlan.reason : null
      // Set when a stop-and-redirect was refused outright: the words are queued
      // below and the run is then stopped, because the person pressed Stop.
      let startupSteer: StudioChatPromptDraft["startupSteer"]
      // A handover candidate is ratified against the durable preceding snapshot
      // by queueFollowUpPrompt after that handover answers.
      if (queueReason === "queue_not_empty" && followUpBehavior === "steer" && liveRunId
        && messageAttachments.length === 0 && !submissionContext?.githubTaskContext && !redirectNow
        && (queuedRows.length > 0 || handingOver > 0)
        && queuedRows.every(row => row.startupSteer?.runId === liveRunId && row.queueDelivery?.state !== "delivery_unknown")
        && !/^\/(?:compact|clear)(?:\s|$)/.test(sentPrompt)) {
        startupSteer = { runId: liveRunId, messageId: buildStudioChatPromptDraftId(), origin: "new" }
      }
      let stopAfterQueue = false
      // A run is going and its harness takes live input: hand the message to the
      // agent itself (the CLI experience).
      if (followUpPlan.kind === "steer") {
        decision.steerHandover = reserveAgentChatFollowUpHandover(queueHandOverChainRef.current, activeConversationKey)
        const attempt = resolveCodevalancheComposerSteerAttempt({
          pending: unconfirmedSteer,
          runId: followUpPlan.runId,
          message: sentPrompt,
          buildMessageId: buildStudioChatPromptDraftId,
          ...(steerMaterials?.length ? { materials: steerMaterials } : {}),
          ...(redirectNow ? { mode: "now" as const } : {}),
        })
        pendingSteerAttemptRef.current.set(activeConversationKey, contentIntent ? { ...attempt, contentIntent } : attempt)
        const steeredFiles = steerMaterials?.length ? messageAttachments : []
        steerFiles.holdAgentChatSteerFilesFor(attempt.messageId, activeConversationKey, steeredFiles.map((file) => file.localId))
        // B2: the words leave the box NOW, like any sent message, and stand in
        // the conversation as "sending…" -- the person types the next message
        // straight away. RETIRED HERE: the words stayed in the box until the
        // server answered, so the next keystrokes extended a message already sent.
        if (leaveBoxForSteer(sentPrompt)) wordsInHand = holdWords(messageAttachments)
        takeOffScreen()
        steerPresentation?.project(attempt, "sending", undefined, steerFiles.summarizeAgentChatSteerFiles(steeredFiles), submissionContext?.capturedAt)
        const delivery = await holdSteerHandOver(() =>
          steerRunningAgent(attempt, {
            ...(followUpPlan.heldAfterAnswer ? { heldAfterAnswer: true } : {}),
            // Ctrl+Enter asked to steer this one message although the setting is Queue.
            ...(followUpBehavior === "steer" && followUpCapability.effectiveBehavior !== "steer" ? { steerChosenForThisMessage: true } : {}),
          }))
        const afterSteer = planAgentChatFollowUpAfterSteer(delivery)
        if (afterSteer.kind === "accepted") {
          settleSteerFiles(attempt, true)
          steerPresentation?.project(attempt, "delivered")
          forgetPendingSteerAttempt(attempt)
          decision.route = "steer"
          const steerId = buildCodevalancheStudioSteerMessageId(attempt.runId, attempt.messageId)
          if (steerId) decision.steer = { runId: attempt.runId, steerId }
          return (outcome = "accepted")
        }
        // An unknown delivery may already be with the agent, so the message is
        // never queued as well — and the sentence claims neither outcome (lane
        // L2-A, round 5; it used to say nothing at all).
        if (afterSteer.kind === "keep_visible") {
          keepUnconfirmedSteerVisible(attempt, sentWith)
          wordsInHand = null
          if (isModelAuthorityTicketCurrent(modelAuthorityTicket)) announceUnconfirmedSteer()
          return (outcome = "refused")
        }
        // A definite "not delivered": the words go to the queue, and the entry stands until their row does.
        settleSteerFiles(attempt, false)
        standing = attempt
        forgetPendingSteerAttempt(attempt)
        queueReason = afterSteer.reason
        if (delivery === "refused" && followUpBehavior === "steer"
          && !redirectNow && messageAttachments.length === 0 && !submissionContext?.githubTaskContext
          && !/^\/(?:compact|clear)(?:\s|$)/.test(sentPrompt)) {
          startupSteer = { runId: attempt.runId, messageId: attempt.messageId, origin: "refused" }
        }
        // Stop (or Esc) with words, refused by the server before anything reached
        // the agent -- a Projects conversation that takes no live input
        // (`queue_required`: waiting on the owner, project paused, not the
        // thread's current run) or any other definite refusal. The words still
        // go to the queue, and the run still stops: Stop means stop. Never on an
        // unknown outcome above, where the redirect may already be stopping it.
        // RETIRED HERE: the words were queued and nothing stopped the run, so the
        // agent kept working (and editing files) after Stop was pressed.
        stopAfterQueue = attempt.mode === "now"
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return (outcome = "refused")
      }
      if (!isPermissionPolicyCurrent()) return (outcome = "refused")
      // Stop pressed while this message was on its way: the turn it was sent into is over, so it is
      // neither queued nor started (`giveWordsBack`). A message sent after Stop goes on as always.
      if (readAgentChatPersonStops(activeConversationKey) !== stopsAtSend) {
        if (!wordsInHand && !boxHolds(readSteerBox(), sentPrompt)) wordsInHand = holdWords(messageAttachments)
        return (outcome = "refused")
      }
      const submitModelSelection = resolveChatModelSelectionForSubmit()
      // P14: the id of a send is born once, at the first press, and kept with the words in the box;
      // every edit of the words drops it. A second press on the same words carries the same id.
      if (!queueReason && !composerDraftRef.current?.pendingAdmissionKey?.trim()) {
        patchActiveComposerDraft({
          pendingAdmissionKey: buildStudioChatPromptDraftId(),
          pendingAdmissionCreatedAt: submissionContext?.capturedAt ?? new Date().toISOString(),
        })
      }
      const draftPlan = buildAgentChatSubmitDraftPlan({
        executionContext,
        activeWorkspaceRevision: getActiveComposerDraftWorkspaceRevision(),
        buildDraftId: buildStudioChatPromptDraftId,
        restoredAdmissionKey: composerDraftRef.current?.pendingAdmissionKey,
        restoredAdmissionCreatedAt: composerDraftRef.current?.pendingAdmissionCreatedAt,
        ...(sentPrompt !== liveAgentPrompt ? { displayPrompt: liveAgentPrompt } : {}),
        chat: { ...(submitModelSelection.chat === chat ? submitChat : { ...submitModelSelection.chat, agentPrompt: sentPrompt }),
          isRunningAgent: isRunning && !retryAdmittedSend },
        conversationId: input.conversationId,
        desktopModeEnabled: readCodevalancheDesktopModeFromGlobal().enabled,
        now: () => submissionContext?.capturedAt ?? new Date().toISOString(),
        selectedChatModel: submitModelSelection.selectedChatModel,
        selectedModelChoice: submitModelSelection.selectedModelChoice,
        selectedChatModelIntelligence: submitModelSelection.selectedChatModelIntelligence,
        nativePermission: sendPermission,
      })
      if (draftPlan.kind === "error") {
        input.setError(draftPlan.message)
        return (outcome = "refused")
      }
      if (queueReason || draftPlan.kind === "queue") {
        decision.route = "queue"
        wordsInHand = null
        const queued = await queueFollowUpPrompt(
          queueReason ?? "run_live",
          sentPrompt,
          fastModeSubmission,
          submissionContext?.capturedAt,
          executionContext,
          submissionContext?.githubTaskContext,
          sendPermission,
          startupSteer,
          undefined,
          decision.steerHandover,
          { stopsAtSend, fileIds: messageAttachments.map((file) => file.localId), ...(standing ? { takeOffScreen } : {}) },
        )
        // Queue first, then stop: the words are already waiting when the stop
        // lands (Stop pauses the queue, so they wait for Resume, as any queued
        // row does after Stop). Keep the run and instant from the original press.
        if (stopAfterQueue && redirectTarget && isModelAuthorityTicketCurrent(modelAuthorityTicket)) ports.stopAgentRun?.(redirectTarget)
        return (outcome = queued)
      }
      if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return (outcome = "refused")
      // The composer's references ride ON the submitted draft. Stamped here
      // rather than inside the plan builder so every route that receives a draft
      // — every native harness run — reads them from one place.
      const nativeParameter = resolveCodevalancheComposerFastModeSubmissionForModel(
        draftPlan.submittedModel,
        fastModeSubmission,
      )
      const fastModeDraft: StudioChatRunPromptDraft = nativeParameter
        ? { ...draftPlan.draft, nativeParameter }
        : draftPlan.draft
      const referencedDraft: StudioChatRunPromptDraft = chat.composerReferences.length > 0
        ? { ...fastModeDraft, references: [...chat.composerReferences] }
        : fastModeDraft
      // The GitHub task context rides after the words in the body only; displayBody stays the person's words.
      const draftForRun: StudioChatRunPromptDraft = submissionContext?.githubTaskContext
        ? { ...referencedDraft, body: buildGithubTaskSubmission(referencedDraft.body, submissionContext.githubTaskContext).body }
        : referencedDraft
      // Sent straight away, a retry is spent: nothing ran or waited, so it is
      // first already. If it fails again, the restore marks it again.
      failedSendRetryMarkersRef.current.take(activeConversationKey)
      // Q61 (lane MB): the transcript waits to anchor on THIS turn only when this
      // send starts one. RETIRED HERE: priming on every send -- a message that
      // went to the queue or to the running agent never becomes this window's
      // pending turn, so the wait never ended and the conversation stopped
      // following its end (the queued row's answer stayed below the fold).
      primeSubmittedTurnAutoFollow(submissionContext?.voice ? "voice" : undefined)
      // From here the start gives its own words back; it takes nothing while another send holds the slot.
      if (!isSubmittingRef.current.has(activeConversationKey)) wordsInHand = null
      takeOffScreen()
      const started = await submitDraftAfterPermission({
        isPermissionPolicyCurrent,
        onAdmittedConversation: submissionContext?.onTaskAdmitted,
        onConversationMaterialized: submissionContext?.onConversationMaterialized,
        draft: submissionContext?.voice && submissionContext.playbackPlace
          ? { ...draftForRun, playbackPlace: submissionContext.playbackPlace } : draftForRun,
        ...(draftPlan.submittedModelId !== undefined ? { submittedModelId: draftPlan.submittedModelId } : {}),
        submittedModel: draftPlan.submittedModel,
        modelAuthorityTicket,
      })
      if (!started) cancelSubmittedTurnAutoFollow()
      return (outcome = started ? "accepted" : "refused")
    } catch (error) {
      // Only the plain React form has no caller awaiting a rejected submission.
      if (!prepareForm) throw error
      return (outcome = "refused")
    } finally {
      decision.steerHandover?.finish()
      takeOffScreen()
      if (outcome !== "accepted" && wordsInHand !== null) giveWordsBack(wordsInHand)
      if (outcome === "accepted") {
        submissionContext?.onRouted?.(decision.route, decision.steer)
        // A message went out: the Figma chip's × no longer holds.
        resetCodevalancheStudioFigmaContextDismissal()
      }
    }
  }
  // Bind at render time. Preparation still reads the live textarea and policy at the gesture.
  const forForm = (prepare: StudioChatFormPreparation) => handleRunAgentLoop.bind(null, prepare)
  return { handleRunAgentLoop: Object.assign(handleRunAgentLoop.bind(null, null), { forForm }), retryUnconfirmedSteer, discardUnconfirmedSteer }
}
