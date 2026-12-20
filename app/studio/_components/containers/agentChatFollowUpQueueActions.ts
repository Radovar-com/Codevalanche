import { useEffect } from "react"
import { buildGithubTaskSubmission } from "../githubTaskSubmission.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft, StudioChatRunLocalEntry, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheComposerFastModeSubmission } from "../codevalancheComposerFastModeBinding.ts"
import { describeCodevalancheStudioComposerFollowUpNotQueuedNotice, CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE,
  resolveCodevalancheStudioComposerQueuedFollowUpNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel"
import { countAgentChatPendingQueuedPrompts, resolveAgentChatQueueHold, resolveAgentChatQueuePauseReason } from "./agentChatQueueAuthorityClient"
import { joinAgentChatReturnedFollowUp, type AgentChatMaterializedConversation, type AgentChatCommittedFollowUpDoors } from "./agentChatMaterializingFollowUp"
import type { AgentChatFollowUpQueueReason } from "./agentChatFollowUpSubmitPlan"
import type { AgentChatFailedSendRetryMarkers } from "./agentChatFailedSendRetryMarker"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { keepAgentChatLostFollowUp, registerAgentChatLostFollowUpDoor, releaseAgentChatLostFollowUpDoor } from "./agentChatLostFollowUps"
import { splitCodevalancheFigmaContextPrompt } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { buildStudioChatPromptDraftId } from "./studioComposerDraftStorage"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { agentChatRunEntrySelection } from "./agentChatRunSelectionPresentation.ts"
import { resolveStudioQueuedSteerFeedback } from "./agentChatQueuedSteerFeedback.ts"
import { holdAgentChatSubmissionHandover, type AgentChatSubmitSlots } from "./agentChatSubmitAdmissionActions"

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type ComposerController = ReturnType<typeof import("./useStudioComposerController").useStudioComposerController>
type QueueAuthority = ReturnType<typeof import("./agentChatQueueAuthorityHook").useAgentChatQueueAuthority>

const followUpHandoverStates = new WeakMap<Promise<void>, { earlier: Promise<void> | undefined; queued: boolean }>()

/** A potential fallback keeps its place without blocking later live Steer requests. */
export function hasQueuedAgentChatFollowUp(chain: Map<string, Promise<void>>, conversationKey: string): boolean {
  let tail = chain.get(conversationKey)
  while (tail) {
    const state = followUpHandoverStates.get(tail)
    if (!state || state.queued) return true
    tail = state.earlier
  }
  return false
}

export function reserveAgentChatFollowUpHandover(chain: Map<string, Promise<void>>, conversationKey: string) {
  const earlier = chain.get(conversationKey)
  let release = () => {}
  const completed = new Promise<void>(resolve => { release = resolve })
  const state = { earlier, queued: false }
  const tail = earlier ? earlier.then(() => {
    state.earlier = undefined
    return completed
  }) : completed
  followUpHandoverStates.set(tail, state)
  chain.set(conversationKey, tail)
  return {
    earlier,
    markQueued: () => { state.queued = true },
    finish: () => {
      state.queued = false
      release()
      // Other live Steers may settle in any order. Keep the chain reachable
      // until every earlier reservation has released its place too.
      void tail.then(() => {
        if (chain.get(conversationKey) === tail) chain.delete(conversationKey)
      })
    },
  }
}

type QueueDoor = (reason: AgentChatFollowUpQueueReason, message: string, fastModeSubmission: CodevalancheComposerFastModeSubmission | null, capturedAt: string | undefined, executionContext?: StudioChatPromptDraft["executionContext"], githubTaskContext?: string, nativePermission?: StudioChatPromptDraft["nativePermission"], startupSteer?: StudioChatPromptDraft["startupSteer"], exactAttachments?: readonly StudioChatPendingAttachment[]) => Promise<"accepted" | "refused">
type FollowUpPorts = {
  input: { conversationId: string }
  activeConversationKey: string
  activeConversationKeyRef: { current: string }
  chatInputRef: { current: HTMLTextAreaElement | null }
  getConversationChatState: (conversationKey: string) => StudioChatState
  agentChatRunActivity: { isRunning: boolean }
  isEditingQueuedPrompt: ComposerController["isEditingQueuedPrompt"]
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  patchStoredComposerDraft: ComposerDraftPorts["patchStoredComposerDraft"]
  failedSendRetryMarkersRef: { current: AgentChatFailedSendRetryMarkers }
  unconfirmedFollowUpsRef: { current: Map<string, StudioChatRunPromptDraft> }
  isSubmittingRef: { current: AgentChatSubmitSlots }
  queueHandOverChainRef: { current: Map<string, Promise<void>> }
  handleQueueAgentPrompt: ComposerController["handleQueueAgentPrompt"]
  readNativePermissionForSubmit?: () => StudioChatPromptDraft["nativePermission"]
  queueAuthority: QueueAuthority
  setStudioFeedbackToast: (toast: StudioFeedbackToastState) => void
  modelAuthorityIdentity: string
  latestModelAuthorityIdentityRef: { current: string }
  committedFollowUpDoorsRef: { current: AgentChatCommittedFollowUpDoors<QueueDoor> }
  /** The words the person typed: a sent message without the Figma context block the agent receives after them. */
  readPersonWords?: (message: string) => string
  /** n10-NATIV T6: the person's Steer/Queue choice for this conversation's harness, read when a refused start arrives. */
  readFollowUpBehavior?: () => "steer" | "queue"
}

export function useAgentChatFollowUpQueueActions(ports: FollowUpPorts) {
  const { activeConversationKey } = ports
  // Release the render's captured ports when its conversation closes.
  useEffect(() => () => releaseAgentChatLostFollowUpDoor(activeConversationKey), [activeConversationKey])
  return createAgentChatFollowUpQueueActions(ports)
}

/** Owns durable follow-up handover, refusal visibility, and materializing-conversation return. */
export function createAgentChatFollowUpQueueActions(callerPorts: FollowUpPorts) {
  const ports: FollowUpPorts = { readPersonWords: (message) => splitCodevalancheFigmaContextPrompt(message).message, ...callerPorts }
  const { input, activeConversationKey, activeConversationKeyRef, chatInputRef, getConversationChatState,
    isEditingQueuedPrompt, dispatchChatActionForConversation, patchActiveComposerDraft,
    patchStoredComposerDraft, failedSendRetryMarkersRef, unconfirmedFollowUpsRef,
    isSubmittingRef, queueHandOverChainRef, handleQueueAgentPrompt, queueAuthority,
    setStudioFeedbackToast, modelAuthorityIdentity, latestModelAuthorityIdentityRef, committedFollowUpDoorsRef } = ports
  async function queueFollowUpPrompt(
    reason: AgentChatFollowUpQueueReason,
    message: string,
    fastModeSubmission: CodevalancheComposerFastModeSubmission | null,
    capturedAt: string | undefined,
    executionContext?: StudioChatPromptDraft["executionContext"],
    githubTaskContext?: string,
    nativePermission?: StudioChatPromptDraft["nativePermission"],
    startupSteer?: StudioChatPromptDraft["startupSteer"],
    /** n10-S5.7: the message's own files (a refused start), instead of the composer's. */
    exactAttachments?: readonly StudioChatPendingAttachment[],
    reservedHandover?: ReturnType<typeof reserveAgentChatFollowUpHandover>,
  ): Promise<"accepted" | "refused"> {
    const sendPermission = structuredClone(nativePermission !== undefined ? nativePermission : ports.readNativePermissionForSubmit?.())
    // A retry of a failed send is spent by this send (lane L2-A, round 4).
    const retryOf = (reason === "retry_first" || reason === "queue_replay") ? failedSendRetryMarkersRef.current.take(activeConversationKey) : null
    const admitted: { draftId: string | null } = { draftId: null }
    // The same words as a follow-up nobody could confirm: send THAT draft again.
    const unconfirmed = unconfirmedFollowUpsRef.current.get(activeConversationKey)
    const reuseDraft = unconfirmed && unconfirmed.body === buildGithubTaskSubmission(message, githubTaskContext).body ? unconfirmed : undefined
    const attempted: { draft: StudioChatRunPromptDraft | null } = { draft: null }
    const handOverKey = activeConversationKey
    const chatAtHandOver = getConversationChatState(handOverKey)
    const referencesAtHandOver = [...chatAtHandOver.composerReferences]
    const attachmentIdsAtHandOver = new Set(chatAtHandOver.pendingChatAttachments.map(file => file.localId))
    // A replay sends the original payload; newer selections stay in the box.
    const handedOverReferences = reuseDraft && !isEditingQueuedPrompt()
      ? [...(reuseDraft.references ?? [])]
      : referencesAtHandOver
    const releaseSubmissionHandover = holdAgentChatSubmissionHandover(isSubmittingRef.current, handOverKey)
    // Q60 (lane MB): hand-overs of one conversation go in the order they were
    // sent, one after another, so each message is its own row in its place.
    const handover = reservedHandover ?? reserveAgentChatFollowUpHandover(queueHandOverChainRef.current, handOverKey)
    handover.markQueued()
    // Q60: the words leave the box as they are handed over, like any sent
    // message -- not when the queue answers, which under load arrived after
    // the person had typed the next message onto them. Not while a queued row
    // is being edited: that submit rewrites the row and clears its own box.
    const boxAtHandOver = activeConversationKeyRef.current === handOverKey
      ? chatInputRef.current?.value ?? getConversationChatState(handOverKey).agentPrompt
      : getConversationChatState(handOverKey).agentPrompt
    // The box holds the person's words; `message` may carry the Figma block the agent receives after them.
    if (!isEditingQueuedPrompt()
      && (boxAtHandOver === message || boxAtHandOver.trimEnd() === (ports.readPersonWords?.(message) ?? message))) {
      const retainedReferences = referencesAtHandOver.filter(reference => !handedOverReferences.includes(reference))
      dispatchChatActionForConversation(handOverKey, { type: "chat/setPrompt", prompt: "" })
      dispatchChatActionForConversation(handOverKey, { type: "chat/setComposerReferences", references: retainedReferences })
      patchActiveComposerDraft({ body: "", references: retainedReferences, pendingAdmissionKey: undefined })
    }
    let queued = false
    let outcomeUnknown = false
    // The rows as they stood when the message was handed over: whether it
    // joins messages sent earlier is part of what the sentence has to say.
    let rowsBeforeSend = getConversationChatState(handOverKey).queuedPrompts
    try {
      if (handover.earlier) await handover.earlier
      rowsBeforeSend = getConversationChatState(handOverKey).queuedPrompts
      const readyIntent = startupSteer && (reason !== "queue_not_empty" || rowsBeforeSend.length > 0
        && rowsBeforeSend.every(row => row.startupSteer?.runId === startupSteer.runId && row.queueDelivery?.state !== "delivery_unknown"))
        ? startupSteer : undefined
      queued = await handleQueueAgentPrompt(fastModeSubmission, message, capturedAt, {
        ...(sendPermission !== undefined ? { nativePermission: sendPermission } : {}),
        executionContext,
        ...(readyIntent ? { startupSteer: readyIntent } : {}),
        composerContext: {
          composerReferences: handedOverReferences,
          // Reconcile only this message's files after the preceding handover;
          // its accepted files have left the composer, and newer files belong to later text.
          pendingChatAttachments: exactAttachments ? [...exactAttachments] : getConversationChatState(handOverKey).pendingChatAttachments
            .filter(file => attachmentIdsAtHandOver.has(file.localId)),
        },
        ...(exactAttachments ? { exactAttachments } : {}),
        githubTaskContext,
        composerBody: ports.readPersonWords?.(message) ?? message,
        ...(retryOf && reason === "retry_first" ? { onAdmitted: (draftId: string) => { admitted.draftId = draftId } } : {}),
        onAttempted: (draft: StudioChatRunPromptDraft) => { attempted.draft = draft },
        ...(reuseDraft ? { reuseDraft } : {}),
      }) === true
    } catch {
      // The queue client throws only when nobody can say whether the queue took
      // the message: the answer was lost AND the queue could not be read.
      outcomeUnknown = true
    } finally {
      if (!reservedHandover) handover.finish()
      releaseSubmissionHandover()
    }
    if (queued) {
      const pending = unconfirmedFollowUpsRef.current.get(handOverKey)
      if (pending && pending.id === attempted.draft?.id) unconfirmedFollowUpsRef.current.delete(handOverKey)
    } else if (attempted.draft) {
      // Not confirmed — refused after the queue was read, or unknown. The same
      // words sent again will send this very draft (see above).
      unconfirmedFollowUpsRef.current.set(handOverKey, attempted.draft)
    }
    if (queued && retryOf && admitted.draftId) {
      // THE RETRY GOES FIRST. It entered through the composer's one queue door
      // (at the back); Retry on that row moves it to the front and resumes the
      // queue in one write — the intent whose old replay cannot undo a newer
      // Stop — so it runs before the follow-ups queued behind the failed send,
      // and they follow in their order. If Retry is refused the row stays
      // queued, paused, and the sentence below says so.
      await queueAuthority.retryByPromptId(admitted.draftId).catch(() => false)
    }
    if (queued) {
      // Only the outcomes a person cannot infer from their own setting earn a
      // sentence; an ordinary follow-up keeps the queue's own short one.
      //
      // RETIRED HERE (lane L2-A): the sentence chosen from the pre-send reason
      // alone. It said "your earlier messages go first" over a queue that was
      // paused and would send nothing until Retry, and said nothing when the
      // queue the message joined was paused with nothing ahead of it. The
      // sentence is now decided on the queue the authority returned for this
      // send, as projected for this conversation.
      const rowsAfterSend = getConversationChatState(handOverKey).queuedPrompts
      const notice = resolveCodevalancheStudioComposerQueuedFollowUpNotice({
        reason,
        hold: resolveAgentChatQueueHold({ before: rowsBeforeSend, after: rowsAfterSend }),
        hasEarlierMessages: countAgentChatPendingQueuedPrompts(rowsBeforeSend) > 0,
        pauseReason: resolveAgentChatQueuePauseReason(rowsAfterSend),
      })
      // Owner mockup (24 Oct 2026): the faded bubble at the bottom of the
      // conversation is the confirmation, and a held queue says Retry on it;
      // the sentence is said to assistive technology, never drawn as a toast.
      if (notice) setStudioFeedbackToast({ kind: "success", message: notice, presentation: "announcement" })
      return "accepted"
    }
    if (outcomeUnknown) {
      // RETIRED HERE: "not sent" for an outcome nobody knows. The server may
      // well have queued it — on 0.2.7778 it had, and the second send ran it
      // twice — so the words stay visible with a sentence claiming neither.
      keepUnqueuedFollowUpVisible(message, retryOf, CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE, handedOverReferences)
      return "refused"
    }
    // Point 5 of the owner mockup (24 Oct 2026): really lost -- the queue said
    // no. It stays as the person's bubble, "Didn't get through", Send again;
    // the box and its newer typing are left alone and nothing pops up.
    keepAgentChatLostFollowUp({
      conversationKey: activeConversationKey,
      words: ports.readPersonWords?.(message) ?? message,
      send: { sentMessage: message, reason, retryOf, fastModeSubmission, capturedAt, executionContext, githubTaskContext, nativePermission: sendPermission,
        ...(exactAttachments ? { attachments: exactAttachments } : {}) },
    })
    // The bubble shows the words only; the references handed over with them
    // go back beside whatever the box holds now, so Send again (or the next
    // message) still carries them instead of dropping them.
    if (handedOverReferences.length > 0) {
      const references = [...new Set([...getConversationChatState(activeConversationKey).composerReferences, ...handedOverReferences])]
      dispatchChatActionForConversation(activeConversationKey, { type: "chat/setComposerReferences", references })
      patchActiveComposerDraft({ references, pendingAdmissionKey: undefined })
    }
    return "refused"
  }
  // Send again on a lost bubble goes through THIS render's door, the latest one.
  registerAgentChatLostFollowUpDoor(activeConversationKey, (send) => {
    if (send.retryOf) failedSendRetryMarkersRef.current.attach(activeConversationKey, send.retryOf)
    // n10-NATIV T6 (Maintainer, 15 Nov 2026: Steer as in Claude Code / Codex CLI): a start refused because
    // another run holds the conversation goes INTO that run with Steer, as a message typed while the
    // agent works -- the durable queue hands it to that exact run (startup steer) once the run can take
    // it, behind any message already waiting. Text only: files and session commands wait for the next
    // turn, as with any Steer message. With Queue, or no run named, it waits as before.
    const steerInto = send.holdingRunId && ports.readFollowUpBehavior?.() === "steer"
      && !send.attachments?.length && !send.githubTaskContext && !/^\/(?:compact|clear)(?:\s|$)/.test(send.sentMessage)
      ? send.holdingRunId : null
    void queueFollowUpPrompt(steerInto ? "run_live" : send.reason as AgentChatFollowUpQueueReason, send.sentMessage,
      send.fastModeSubmission as CodevalancheComposerFastModeSubmission | null, send.capturedAt,
      send.executionContext as StudioChatPromptDraft["executionContext"], send.githubTaskContext, send.nativePermission,
      steerInto ? { runId: steerInto, messageId: buildStudioChatPromptDraftId(), origin: "new" } : undefined, send.attachments)
  })
  /**
   * A message the durable queue would not take.
   *
   * RETIRED HERE: the quiet refusal that ended the submit with the message box
   * already emptied — no transcript line, no queued row, no draft, and nothing
   * said. The words come back to the conversation the person is looking at, and
   * the notice explains why they are there. Newer typing is never overwritten:
   * a box the person has typed into since keeps their words, and the unsent
   * message is put back beside them as its own paragraph (Q60), in its origin.
   */
  function keepUnqueuedFollowUpVisible(
    sentMessage: string,
    retryOf?: string | null,
    notice: string = describeCodevalancheStudioComposerFollowUpNotQueuedNotice(),
    returnedReferences: readonly string[] = [],
  ) {
    // The person's own words come back, never the Figma block sent after them.
    const message = ports.readPersonWords?.(sentMessage) ?? sentMessage
    if (!message.trim()) return
    const conversationKey = activeConversationKey
    const currentChat = getConversationChatState(conversationKey)
    const current = currentChat.agentPrompt
    const references = [...new Set([...currentChat.composerReferences, ...returnedReferences])]
    if (!current.trim()) {
      dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt: message })
      dispatchChatActionForConversation(conversationKey, { type: "chat/setComposerReferences", references })
      patchActiveComposerDraft({ body: message, references, pendingAdmissionKey: undefined })
      // Words that were a retry, back in the box, are still that retry.
      if (retryOf) failedSendRetryMarkersRef.current.attach(conversationKey, retryOf)
    } else if (notice !== CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE && !current.includes(message)) {
      // Q60 (lane MB): the words left the box when they were sent, so the
      // person may have typed the next message since. Both stay, as two
      // paragraphs, and the notice below says one was not queued -- never
      // glued together, never one dropped for the other. Not for an outcome
      // nobody knows: that message may be in the queue already, and the same
      // words sent alone are what lets the queue answer from its record.
      const body = joinAgentChatReturnedFollowUp(current, message)
      dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt: body })
      dispatchChatActionForConversation(conversationKey, { type: "chat/setComposerReferences", references })
      patchActiveComposerDraft({ body, references, pendingAdmissionKey: undefined })
    } else if (current.includes(message) && returnedReferences.length > 0) {
      dispatchChatActionForConversation(conversationKey, { type: "chat/setComposerReferences", references })
      patchActiveComposerDraft({ references, pendingAdmissionKey: undefined })
    }
    setStudioFeedbackToast({
      kind: "error",
      message: notice,
    })
  }
  /**
   * A message sent while New task is still becoming a conversation (lane L2-A,
   * round 6; see agentChatMaterializingFollowUp.ts). It leaves New task's box
   * as any sent message does, waits for the conversation, and once the Studio
   * shows it goes through THAT render's queue door — its conversation, its
   * sentence, its "not queued" handling. Never New task's own queue, which
   * would start a second conversation of its own.
   */
  async function queueFollowUpForMaterializingConversation(
    materializing: Promise<AgentChatMaterializedConversation | null>,
    message: string,
    fastModeSubmission: CodevalancheComposerFastModeSubmission | null,
    capturedAt: string | undefined,
    executionContext?: StudioChatPromptDraft["executionContext"],
    githubTaskContext?: string,
    nativePermission?: StudioChatPromptDraft["nativePermission"],
  ): Promise<"accepted" | "refused"> {
    const sendPermission = structuredClone(nativePermission !== undefined ? nativePermission : ports.readNativePermissionForSubmit?.())
    const draftConversationKey = activeConversationKey
    const draftConversationId = input.conversationId
    const sentAsIdentity = modelAuthorityIdentity
    dispatchChatActionForConversation(draftConversationKey, { type: "chat/setPrompt", prompt: "" })
    patchActiveComposerDraft({ body: "", pendingAdmissionKey: undefined })
    const created = await materializing
    const queueDoor = created
      ? await committedFollowUpDoorsRef.current.waitForDoor({
          sourceConversationKey: draftConversationKey,
          targetConversationKey: created.conversationKey,
        })
      : null
    // Another account's composer never receives these words.
    if (latestModelAuthorityIdentityRef.current !== sentAsIdentity) return "refused"
    if (queueDoor) return await queueDoor("run_starting", message, fastModeSubmission, capturedAt, executionContext, githubTaskContext, sendPermission)
    returnMaterializingFollowUpToBox(
      created ?? { conversationKey: draftConversationKey, conversationId: draftConversationId },
      message,
      draftConversationKey,
    )
    return "refused"
  }
  /**
   * The follow-up could not be queued: its words go back to the box of the
   * conversation they belong to — the one New task became, or New task itself
   * when it never became one, next to the first message the Studio put back
   * there — and the sentence says so. Never into a conversation the person
   * moved to meanwhile.
   */
  function returnMaterializingFollowUpToBox(
    conversation: { conversationKey: string; conversationId: string },
    message: string,
    draftConversationKey: string,
  ) {
    const body = joinAgentChatReturnedFollowUp(getConversationChatState(conversation.conversationKey).agentPrompt, ports.readPersonWords?.(message) ?? message)
    dispatchChatActionForConversation(conversation.conversationKey, { type: "chat/setPrompt", prompt: body })
    // This render's composer is New task's; any other box is its stored draft.
    if (conversation.conversationKey === draftConversationKey && activeConversationKeyRef.current === draftConversationKey) {
      patchActiveComposerDraft({ body, pendingAdmissionKey: undefined })
    } else {
      patchStoredComposerDraft(conversation.conversationId, { body })
    }
    setStudioFeedbackToast({ kind: "error", message: describeCodevalancheStudioComposerFollowUpNotQueuedNotice() })
  }
  return { queueFollowUpPrompt, queueFollowUpForMaterializingConversation, readUnconfirmedFollowUp: () => unconfirmedFollowUpsRef.current.get(activeConversationKey) }
}

type QueuedSteerPorts = Pick<FollowUpPorts, "activeConversationKey" | "dispatchChatActionForConversation" | "setStudioFeedbackToast"> & {
  getConversationChatState: (conversationKey: string) => Pick<StudioChatState, "queuedPrompts">
  chat: Pick<StudioChatState, "selectedChatRunChoice" | "selectedChatModelId">
  readWorkingRunId: () => string | null | undefined
  queueAuthority: Pick<QueueAuthority, "steerQueuedPromptByPromptId" | "resendQueuedSteerByPromptId" | "discardQueuedSteerByPromptId">
}

/** The backend reserves, delivers and settles each row. These handlers present its outcome in the originating conversation. */
export function createAgentChatQueuedSteerActions({
  activeConversationKey, getConversationChatState, chat, readWorkingRunId, queueAuthority,
  dispatchChatActionForConversation, setStudioFeedbackToast,
}: QueuedSteerPorts) {
  function readQueuedPrompt(promptId: string) {
    return getConversationChatState(activeConversationKey).queuedPrompts.find((prompt) => prompt.id === promptId)
  }

  async function handleSteerQueuedPrompt(promptId: string) {
    const queuedPrompt = readQueuedPrompt(promptId)
    if (!queuedPrompt || !queuedPrompt.body.trim()) return null
    const runId = readWorkingRunId()
    if (!runId) {
      setStudioFeedbackToast({
        kind: "error",
        message: studioT("studio.core.queuedFollowUpCouldNotBeSteeredItStaysQueued"),
      })
      return null
    }
    const result = await queueAuthority.steerQueuedPromptByPromptId(promptId, runId)
    if (result.status === "delivered") {
      const entry: StudioChatRunLocalEntry = {
        id: result.messageId || `desktop-run-steer:${runId}:${promptId}`,
        role: "user",
        title: "You",
        body: result.body ?? queuedPrompt.body,
        createdAt: result.createdAt || new Date().toISOString(),
        ...agentChatRunEntrySelection(queuedPrompt),
      }
      dispatchChatActionForConversation(activeConversationKey, { type: "chat/addLocalEntries", entries: [entry] })
    }
    // Q66: confirmed delivery appears in the conversation; the accompanying acknowledgement is an announcement.
    setStudioFeedbackToast(resolveStudioQueuedSteerFeedback(result, studioT))
    return result.status
  }

  /** Resend and discard are explicit decisions for a delivery the provider could not confirm. */
  async function handleDecideQueuedSteer(decision: "resend" | "discard", promptId: string) {
    const queuedPrompt = readQueuedPrompt(promptId)
    const result = decision === "resend"
      ? await queueAuthority.resendQueuedSteerByPromptId(promptId)
      : await queueAuthority.discardQueuedSteerByPromptId(promptId)
    if (result.status === "delivered") {
      const entry: StudioChatRunLocalEntry = {
        id: result.messageId || `desktop-run-steer:resend:${promptId}`,
        role: "user",
        title: "You",
        body: result.body ?? queuedPrompt?.body ?? "",
        createdAt: result.createdAt || new Date().toISOString(),
        ...(queuedPrompt ? agentChatRunEntrySelection(queuedPrompt) : chat.selectedChatRunChoice ? { modelChoice: chat.selectedChatRunChoice } : { modelId: chat.selectedChatModelId ?? "" }),
      }
      if (entry.body.trim()) {
        dispatchChatActionForConversation(activeConversationKey, { type: "chat/addLocalEntries", entries: [entry] })
      }
    }
    setStudioFeedbackToast(resolveStudioQueuedSteerFeedback(result, studioT))
  }
  return { handleSteerQueuedPrompt, handleDecideQueuedSteer }
}
