import type { CodevalancheConversationTurnLedgerSnapshot } from "./conversationTurnLedgerContract.ts"
import {
  effectiveCodevalancheConversationTurnHead,
  projectCodevalancheConversationTurnReservation,
  type CodevalancheConversationTurnJournalState,
} from "./conversationTurnLedgerJournal.ts"

export function projectCodevalancheConversationTurnSnapshot(input: {
  identity: CodevalancheConversationTurnLedgerSnapshot["identity"]
  identityHash: string
  state: CodevalancheConversationTurnJournalState
}): CodevalancheConversationTurnLedgerSnapshot {
  return {
    identity: input.identity,
    identityHash: input.identityHash,
    branchAnchor: input.state.initialized?.branchAnchor ?? null,
    journalRevision: input.state.journalRevision,
    journalDigest: input.state.journalDigest,
    headWatermark: effectiveCodevalancheConversationTurnHead(input.state),
    activeReservation: input.state.activeReservation
      ? projectCodevalancheConversationTurnReservation(input.state.activeReservation, input.identityHash)
      : null,
    acceptedTurns: input.state.acceptedTurns,
    repairedTornTail: input.state.repairedTornTail,
  }
}
