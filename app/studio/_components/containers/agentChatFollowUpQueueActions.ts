import { useEffect } from "react"
import { buildGithubTaskSubmission } from "../githubTaskSubmission.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft, StudioChatRunLocalEntry, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheComposerFastModeSubmission } from "../codevalancheComposerFastModeBinding.ts"
import { describeCodevalancheStudioComposerFollowUpNotQueuedNotice, CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE,
  resolveCodevalancheStudioComposerQueuedFollowUpNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel"
import { countAgentChatPendingQueuedPrompts, resolveAgentChatQueueHold, resolveAgentChatQueuePauseReason } from "./agentChatQueueAuthorityClient"
import { type AgentChatMaterializedConversation, type AgentChatCommittedFollowUpDoors } from "./agentChatMaterializingFollowUp"
import type { AgentChatFollowUpQueueReason } from "./agentChatFollowUpSubmitPlan"
import type { AgentChatFailedSendRetryMarkers } from "./agentChatFailedSendRetryMarker"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { type AgentChatLostFollowUpSend, forgetAgentChatMessageInBox, keepAgentChatLostFollowUp, readAgentChatMessageInBox, registerAgentChatLostFollowUpDoor, releaseAgentChatLostFollowUpDoor } from "./agentChatLostFollowUps"
import { readAgentChatPersonStops, returnAgentChatFollowUp, standAgentChatFollowUpApart } from "./agentChatReturnedFollowUp.ts"
import { selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments.ts"
import { splitCodevalancheFigmaContextPrompt } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { buildStudioChatPromptDraftId } from "./studioComposerDraftStorage"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { agentChatRunEntrySelection } from "./agentChatRunSelectionPresentation.ts"
import { summarizeAgentChatSteerFiles } from "./agentChatSteerFiles.ts"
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

type QueueDoor = (reason: AgentChatFollowUpQueueReason, message: string, fastModeSubmission: CodevalancheComposerFastModeSubmission | null, capturedAt: string | undefined, executionContext?: StudioChatPromptDraft["executionContext"], githubTaskContext?: string, nativePermission?: StudioChatPromptDraft["nativePermission"], startupSteer?: StudioChatPromptDraft["startupSteer"], exactAttachments?: readonly StudioChatPendingAttachment[], reservedHandover?: undefined, sent?: SentEarlier) => Promise<"accepted" | "refused">
/**
 * A message sent before it reached the queue: the Stops counted then, and the files and references that are its own. `draftId`: the identity its bubble kept.
 * `unconfirmedDraft`: the exact draft of a bubble nobody could confirm, asked about again.
 * `takeOffScreen`: its "sending" bubble stands until its queued row, or its returned words, take its place.
 */
type SentEarlier = { stopsAtSend: number; keepBox?: boolean; composerBody?: string; fileIds?: readonly string[]; references?: readonly string[]; draftId?: string; unconfirmedDraft?: StudioChatRunPromptDraft; takeOffScreen?: () => void }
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
    ownAttachments?: readonly StudioChatPendingAttachment[],
    reservedHandover?: ReturnType<typeof reserveAgentChatFollowUpHandover>,
    sent?: SentEarlier,
  ): Promise<"accepted" | "refused"> {
    const stopsAtSend = sent?.stopsAtSend ?? readAgentChatPersonStops(activeConversationKey)
    const sendPermission = structuredClone(nativePermission !== undefined ? nativePermission : ports.readNativePermissionForSubmit?.())
    // A retry of a failed send is spent by this send (lane L2-A, round 4).
    const retryOf = (reason === "retry_first" || reason === "queue_replay") ? failedSendRetryMarkersRef.current.take(activeConversationKey) : null
    const admitted: { draftId: string | null } = { draftId: null }
    // Only the box's own Send saves an open edit. A message sent on its own never does, and what the box
    // holds meanwhile belongs to the edited row.
    // RETIRED HERE: any send while a row was edited, so Send again on another message rewrote that row.
    const editsQueuedRow = !sent && isEditingQueuedPrompt()
    // A spoken turn owns no part of the box and still passes the normal
    // capacity and deduplication gates (a draftId would mean a retry).
    const boxIsAnotherRows = sent?.keepBox || (!!sent && isEditingQueuedPrompt())
    const body = buildGithubTaskSubmission(message, githubTaskContext).body
    // A bubble's message, or a refused start's, brings its own identity and files; any other is the box's.
    // A live send already left the box. Even identical words typed since belong to a new draft.
    const fromLiveSend = Boolean(sent?.takeOffScreen)
    const isBoxMessage = !sent?.draftId && !ownAttachments && !fromLiveSend
    // The message nobody could confirm, still in the box as it was: send THAT draft again.
    // RETIRED HERE: matched by its words alone, so the same words with another file sent the first file again.
    const unconfirmed = isBoxMessage ? readUnconfirmedDraftInBox() : sent?.unconfirmedDraft
    const reuseDraft = unconfirmed?.body === body ? unconfirmed : undefined
    // After a restart only its saved identity is left, and it is enough for the queue to know the message.
    const inBox = reuseDraft || !isBoxMessage ? undefined : readMessageInBox()
    const asksInBox = !editsQueuedRow && inBox?.body === body
    const draftIdAsked = sent?.draftId ?? (asksInBox ? inBox?.id : undefined)
    // Asked under its identity it goes exactly as it was sent: a file or reference added since stays in the box.
    const boxed = asksInBox ? readAgentChatMessageInBox(activeConversationKey)?.send : undefined
    const exactAttachments = ownAttachments ?? boxed?.attachments
    const attempted: { draft: StudioChatRunPromptDraft | null } = { draft: null }
    const handOverKey = activeConversationKey
    const chatAtHandOver = getConversationChatState(handOverKey)
    const referencesAtHandOver = boxIsAnotherRows ? [] : [...chatAtHandOver.composerReferences]
    const attachmentIdsAtHandOver = new Set(boxIsAnotherRows ? [] : sent?.fileIds ?? chatAtHandOver.pendingChatAttachments.map(file => file.localId))
    // A replay sends the original payload; newer selections stay in the box.
    const handedOverReferences = reuseDraft && !editsQueuedRow
      ? [...(reuseDraft.references ?? [])]
      : [...(sent?.references ?? boxed?.references ?? (fromLiveSend ? [] : referencesAtHandOver))]
    const releaseSubmissionHandover = holdAgentChatSubmissionHandover(isSubmittingRef.current, handOverKey)
    // Q60 (lane MB): hand-overs of one conversation go in the order they were
    // sent, one after another, so each message is its own row in its place.
    const handover = reservedHandover ?? reserveAgentChatFollowUpHandover(queueHandOverChainRef.current, handOverKey)
    handover.markQueued()
    // Q60: the words leave the box as they are handed over, like any sent
    // message -- not when the queue answers, which under load arrived after
    // the person had typed the next message onto them. Not while a queued row
    // is being edited: that submit rewrites the row and clears its own box. A
    // bubble's words left the box long ago: the same words there are newer.
    const boxAtHandOver = activeConversationKeyRef.current === handOverKey
      ? chatInputRef.current?.value ?? getConversationChatState(handOverKey).agentPrompt
      : getConversationChatState(handOverKey).agentPrompt
    // Keep the person's own words separate from the page or Figma context the agent receives.
    const composerBody = sent?.composerBody ?? ports.readPersonWords?.(message) ?? message
    if (!sent?.keepBox && !isEditingQueuedPrompt() && !sent?.draftId && !fromLiveSend
      && (boxAtHandOver === message || boxAtHandOver === composerBody || boxAtHandOver.trimEnd() === composerBody)) {
      const retainedReferences = referencesAtHandOver.filter(reference => !handedOverReferences.includes(reference))
      dispatchChatActionForConversation(handOverKey, { type: "chat/setPrompt", prompt: "" })
      dispatchChatActionForConversation(handOverKey, { type: "chat/setComposerReferences", references: retainedReferences })
      patchActiveComposerDraft({ body: "", references: retainedReferences, pendingAdmissionKey: undefined })
    }
    let queued = false
    let outcomeUnknown = false
    let stoppedSinceSent = false
    // The rows as they stood when the message was handed over: whether it
    // joins messages sent earlier is part of what the sentence has to say.
    let rowsBeforeSend = getConversationChatState(handOverKey).queuedPrompts
    try {
      if (handover.earlier) await handover.earlier
      rowsBeforeSend = getConversationChatState(handOverKey).queuedPrompts
      const readyIntent = startupSteer && (reason !== "queue_not_empty" || rowsBeforeSend.length > 0
        && rowsBeforeSend.every(row => row.startupSteer?.runId === startupSteer.runId && row.queueDelivery?.state !== "delivery_unknown"))
        ? startupSteer : undefined
      stoppedSinceSent = !editsQueuedRow && readAgentChatPersonStops(handOverKey) !== stopsAtSend
      queued = !stoppedSinceSent && await handleQueueAgentPrompt(fastModeSubmission, message, capturedAt, {
        dispatchAfterAdmission: action => dispatchChatActionForConversation(handOverKey, action),
        sourceIsVisible: () => !sent?.keepBox && !fromLiveSend && activeConversationKeyRef.current === handOverKey,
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
        ...(draftIdAsked ? { draftId: draftIdAsked } : {}),
        ...(editsQueuedRow ? {} : { notAnEdit: true }),
        ...(sent?.draftId || boxIsAnotherRows ? { boxIsNewer: true } : {}),
        stopsAtSend,
        githubTaskContext,
        composerBody,
        onAdmitted: (draftId: string) => {
          sent?.takeOffScreen?.()
          if (retryOf && reason === "retry_first") admitted.draftId = draftId
        },
        onAttempted: (draft: StudioChatRunPromptDraft) => { attempted.draft = draft },
        ...(reuseDraft ? { reuseDraft } : {}),
      }) === true
    } catch {
      // The queue client throws only when nobody can say whether the queue took
      // the message: the answer was lost AND the queue could not be read.
      outcomeUnknown = true
    } finally {
      sent?.takeOffScreen?.()
      if (!reservedHandover) handover.finish()
      releaseSubmissionHandover()
    }
    // Once offered to the queue, the message owns its files even if the person replaces them in the box.
    const ownFiles = new Set(sent?.fileIds ?? attachmentIdsAtHandOver)
    const draftId = attempted.draft?.id ?? draftIdAsked
    const send: AgentChatLostFollowUpSend = { sentMessage: message, reason, retryOf, fastModeSubmission, capturedAt, executionContext, githubTaskContext, nativePermission: sendPermission,
      ...(sent?.composerBody !== undefined ? { composerBody } : {}),
      ...(draftId ? { draftId } : {}),
      attachments: exactAttachments ?? attempted.draft?.attachments
        ?? getConversationChatState(handOverKey).pendingChatAttachments.filter(file => ownFiles.has(file.localId)) }
    if (stoppedSinceSent) {
      // Stop ended the turn this message was sent into. In an empty queue nothing
      // would hold it, so it would start by itself: it goes back to the person.
      returnToPerson(handOverKey, input.conversationId, send, handedOverReferences, sent?.keepBox)
      return "refused"
    }
    if (queued) {
      const pending = unconfirmedFollowUpsRef.current.get(handOverKey)
      if (pending && pending.id === attempted.draft?.id) unconfirmedFollowUpsRef.current.delete(handOverKey)
      if ((attempted.draft?.id ?? draftIdAsked) === readAgentChatMessageInBox(handOverKey)?.send.draftId) forgetAgentChatMessageInBox(handOverKey)
    } else if (outcomeUnknown && attempted.draft) {
      // Nobody can say: the same message sent again sends this very draft (see above).
      unconfirmedFollowUpsRef.current.set(handOverKey, attempted.draft)
    } else if (attempted.draft) {
      // The queue said no: its bubble keeps this identity, and the box's next message is a new one.
      if (unconfirmedFollowUpsRef.current.get(handOverKey)?.id === draftId) unconfirmedFollowUpsRef.current.delete(handOverKey)
      if (readAgentChatMessageInBox(handOverKey)?.send.draftId === draftId) forgetAgentChatMessageInBox(handOverKey)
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
      // The same words sent alone are what lets the queue answer from its record,
      // so beside newer typing they stand as their own message.
      if (message.trim()) {
        returnToPerson(handOverKey, input.conversationId, { ...send, unconfirmed: true, unconfirmedDraft: attempted.draft ?? undefined }, handedOverReferences, sent?.keepBox)
        setStudioFeedbackToast({ kind: "error", message: CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE })
      }
      return "refused"
    }
    // Point 5 of the owner mockup (24 Oct 2026): really lost -- the queue said
    // no. It stays as the person's bubble, "Didn't get through", Send again;
    // the box and its newer typing are left alone and nothing pops up.
    standAgentChatFollowUpApart({
      conversationKey: activeConversationKey,
      words: composerBody,
      send: { ...send, references: handedOverReferences },
      releaseFiles: (localIds) => releaseBoxFiles(activeConversationKey, input.conversationId, localIds),
    })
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
    return queueFollowUpPrompt(steerInto ? "run_live" : send.reason as AgentChatFollowUpQueueReason, send.sentMessage,
      send.fastModeSubmission as CodevalancheComposerFastModeSubmission | null, send.capturedAt,
      send.executionContext as StudioChatPromptDraft["executionContext"], send.githubTaskContext, send.nativePermission,
      steerInto ? { runId: steerInto, messageId: buildStudioChatPromptDraftId(), origin: "new" } : undefined, send.attachments, undefined, {
        stopsAtSend: readAgentChatPersonStops(activeConversationKey), draftId: send.draftId, unconfirmedDraft: send.unconfirmedDraft,
        // Older bubbles had no reference list. The open draft cannot supply it.
        references: send.references ?? [], composerBody: send.composerBody,
      })
  })
  function releaseBoxFiles(conversationKey: string, conversationId: string, localIds: string[]) {
    const inBox = getConversationChatState(conversationKey).pendingChatAttachments
    const attachments = inBox.filter((file) => !localIds.includes(file.localId))
    // Files that already left this box: its saved draft is not this message's to change.
    if (attachments.length === inBox.length) return
    dispatchChatActionForConversation(conversationKey, { type: "chat/removePendingAttachments", localIds })
    patchStoredComposerDraft(conversationId, { attachments })
  }
  /**
   * The unsent message goes back to its own conversation: into its empty box, or
   * beside newer typing as its own bubble (agentChatReturnedFollowUp.ts).
   */
  function returnToPerson(conversationKey: string, conversationId: string, send: AgentChatLostFollowUpSend, references: readonly string[] = [], keepBox = false) {
    const chat = getConversationChatState(conversationKey)
    // The person's own words come back, never the Figma block sent after them.
    const words = send.composerBody ?? ports.readPersonWords?.(send.sentMessage) ?? send.sentMessage
    // A bubble keeps its references with it: in the box they would join another message.
    let standsInBox = false
    returnAgentChatFollowUp({
      conversationKey, words, send: { ...send, references },
      // Beside an open edit it stands apart, also when that box is empty: the box saves the edited row.
      boxIsTaken: keepBox || (activeConversationKeyRef.current === conversationKey && isEditingQueuedPrompt()),
      box: activeConversationKeyRef.current === conversationKey ? chatInputRef.current?.value ?? chat.agentPrompt : chat.agentPrompt,
      boxFiles: chat.pendingChatAttachments.map((file) => file.localId),
      putInBox: (body) => {
        standsInBox = true
        dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt: body })
        patchStoredComposerDraft(conversationId, { body, pendingAdmissionKey: undefined })
        // Words that were a retry, back in the box, are still that retry.
        if (send.retryOf) failedSendRetryMarkersRef.current.attach(conversationKey, send.retryOf)
        // The queue may hold it: its identity is saved, so the same words sent after a restart are not a second message.
        if (send.unconfirmed) keepAgentChatLostFollowUp({ conversationKey, words, send: { ...send, references, inBox: true } })
      },
      releaseFiles: (localIds) => releaseBoxFiles(conversationKey, conversationId, localIds),
    })
    if (standsInBox && references.length > 0) {
      const joined = [...new Set([...chat.composerReferences, ...references])]
      dispatchChatActionForConversation(conversationKey, { type: "chat/setComposerReferences", references: joined })
      patchStoredComposerDraft(conversationId, { references: joined, pendingAdmissionKey: undefined })
    }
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
    const stopsAtSend = readAgentChatPersonStops(draftConversationKey)
    // Its files and references leave the box with its words. Those of the first message, still on its way, stay with that one.
    const { pendingChatAttachments: boxFiles, composerReferences: boxReferences, pendingPrompt: first } = getConversationChatState(draftConversationKey)
    const attachments = selectAgentChatFollowUpAttachments({ isRunning: true, pendingChatAttachments: boxFiles, runningPrompt: first })
    const references = boxReferences.filter((reference) => !first?.references?.includes(reference))
    const leaving = attachments.map((file) => file.localId)
    dispatchChatActionForConversation(draftConversationKey, { type: "chat/setPrompt", prompt: "" })
    dispatchChatActionForConversation(draftConversationKey, { type: "chat/removePendingAttachments", localIds: leaving })
    dispatchChatActionForConversation(draftConversationKey, { type: "chat/setComposerReferences", references: boxReferences.filter((reference) => !references.includes(reference)) })
    patchActiveComposerDraft({ body: "", pendingAdmissionKey: undefined,
      ...(leaving.length ? { attachments: boxFiles.filter((file) => !leaving.includes(file.localId)) } : {}),
      ...(references.length ? { references: boxReferences.filter((reference) => !references.includes(reference)) } : {}) })
    const created = await materializing
    const queueDoor = created
      ? await committedFollowUpDoorsRef.current.waitForDoor({
          sourceConversationKey: draftConversationKey,
          targetConversationKey: created.conversationKey,
        })
      : null
    // Another account's composer never receives these words.
    if (latestModelAuthorityIdentityRef.current !== sentAsIdentity) return "refused"
    // Stop pressed on the first message meanwhile, in New task or in the conversation it became.
    const stopped = readAgentChatPersonStops(draftConversationKey) !== stopsAtSend || (!!created && readAgentChatPersonStops(created.conversationKey) > 0)
    if (queueDoor && !stopped) return await queueDoor("run_starting", message, fastModeSubmission, capturedAt, executionContext, githubTaskContext, sendPermission,
      undefined, attachments, undefined, { stopsAtSend: 0, references })
    // New task never became a conversation: its box can hold the first message, back there too, so the
    // two never share it. Send again from there is the person starting a task with those words.
    returnToPerson(created?.conversationKey ?? draftConversationKey, created?.conversationId ?? draftConversationId, { sentMessage: message, reason: "run_starting", retryOf: null,
      fastModeSubmission, capturedAt, executionContext, githubTaskContext, nativePermission: sendPermission, attachments }, references)
    if (!stopped) setStudioFeedbackToast({ kind: "error", message: describeCodevalancheStudioComposerFollowUpNotQueuedNotice() })
    return "refused"
  }
  /** Whether the box still has every file and reference of a message; more may have joined them since. */
  function boxStillHolds(message: { attachments?: readonly StudioChatPendingAttachment[]; references?: readonly string[] }): boolean {
    const { pendingChatAttachments: files, composerReferences } = getConversationChatState(activeConversationKey)
    return (message.attachments ?? []).every((own) => files.some((file) => file.localId === own.localId || (own.id && file.id === own.id)))
      && (message.references ?? []).every((reference) => composerReferences.includes(reference))
  }
  function readUnconfirmedDraftInBox(): StudioChatRunPromptDraft | undefined {
    const draft = unconfirmedFollowUpsRef.current.get(activeConversationKey)
    return draft && boxStillHolds(draft) ? draft : undefined
  }
  /** The message whose words came back unconfirmed, as the queue would know it. */
  function readMessageInBox(): Pick<StudioChatRunPromptDraft, "id" | "body"> | undefined {
    const send = readAgentChatMessageInBox(activeConversationKey)?.send
    return send?.draftId && boxStillHolds(send) ? { id: send.draftId, body: buildGithubTaskSubmission(send.sentMessage, send.githubTaskContext).body } : undefined
  }
  return { queueFollowUpPrompt, queueFollowUpForMaterializingConversation,
    readUnconfirmedFollowUp: () => readUnconfirmedDraftInBox() ?? readMessageInBox(),
    /** The person changed the box. A handover also empties it, but only an editor change abandons the retry. */
    noteBoxEdit: (prompt: string) => {
      if (!prompt.trim()) unconfirmedFollowUpsRef.current.delete(activeConversationKey)
      forgetAgentChatMessageInBox(activeConversationKey, prompt)
    } }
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
        ...(queuedPrompt.attachments?.length ? { attachments: summarizeAgentChatSteerFiles(queuedPrompt.attachments) } : {}),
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
