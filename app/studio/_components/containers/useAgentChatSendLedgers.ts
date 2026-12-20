"use client"

import { useRef } from "react"
import type { AgentChatSubmitSlots } from "./agentChatSubmitAdmissionActions.ts"
import { createAgentChatAdmissionCancelLatch } from "./agentChatStopRunActions.ts"
import type { StudioChatRunPromptDraft as StudioChatPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { createAgentChatQueueClaimLedger } from "./agentChatQueueSettlement.ts"
import { createAgentChatFailedSendRetryMarkers } from "./agentChatFailedSendRetryMarker.ts"
import {
  createAgentChatCommittedFollowUpDoors,
  createAgentChatMaterializingDrafts,
} from "./agentChatMaterializingFollowUp.ts"

/**
 * The chat container's send and queue ledgers (R2, chat split A): only where
 * the refs are created moved here, unchanged; every read and write stays in the
 * container. Two hooks, because the container creates the two groups at two
 * places with other hooks between them, and the order of hooks must not change.
 */
export function useAgentChatSubmitRefs() {
  const annotatedTurnInFlightRef = useRef(new Set<string>())
  const isSubmittingRef = useRef<AgentChatSubmitSlots>(new Map())
  // Q60: each conversation hands its queued messages over in send order.
  const queueHandOverChainRef = useRef(new Map<string, Promise<void>>())
  return { annotatedTurnInFlightRef, isSubmittingRef, queueHandOverChainRef }
}

/**
 * `FollowUpDoor` is the container's `typeof queueFollowUpPrompt`, declared
 * below the call, so the type is passed in instead of read here.
 */
export function useAgentChatSendLedgers<FollowUpDoor>(modelAuthorityEpoch: string) {
  // Lot E — E1 (R2 S1b): the queue claims this window holds, one record per conversation.
  const queueClaimLedgerRef = useRef(createAgentChatQueueClaimLedger())
  const admissionCancelLatchRef = useRef(createAgentChatAdmissionCancelLatch())
  // The words the Studio put back after a failed send are a retry of that
  // send, per conversation (lane L2-A, round 4).
  const failedSendRetryMarkersRef = useRef(createAgentChatFailedSendRetryMarkers())
  // The exact draft handed to the queue whose outcome nobody confirmed, per
  // conversation. Sending the same words again sends THIS draft, so the server
  // answers from its record instead of adding a second row (lane L2-A, round 5).
  const unconfirmedFollowUpsRef = useRef(new Map<string, StudioChatPromptDraft>())
  // A New task being turned into a conversation, by the draft's key, and the
  // queue door of the last committed render: a follow-up sent in between
  // waits for the conversation and is queued there (lane L2-A, round 6).
  const materializingDraftsRef = useRef(createAgentChatMaterializingDrafts())
  const committedFollowUpDoorsRef = useRef(createAgentChatCommittedFollowUpDoors<FollowUpDoor>())
  const queueAndRunnerAuthorityEpochRef = useRef(modelAuthorityEpoch)
  if (queueAndRunnerAuthorityEpochRef.current !== modelAuthorityEpoch) {
    queueAndRunnerAuthorityEpochRef.current = modelAuthorityEpoch
    queueClaimLedgerRef.current.clear() // Lot E — E1 (R2 S1b)
    failedSendRetryMarkersRef.current.clear()
    unconfirmedFollowUpsRef.current.clear()
  }
  return {
    queueClaimLedgerRef,
    admissionCancelLatchRef,
    failedSendRetryMarkersRef,
    unconfirmedFollowUpsRef,
    materializingDraftsRef,
    committedFollowUpDoorsRef,
  }
}
