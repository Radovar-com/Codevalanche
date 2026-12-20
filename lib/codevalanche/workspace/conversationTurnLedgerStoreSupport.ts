import {
  CodevalancheConversationTurnLedgerError,
  assertCanonicalIdentifier,
  parseCodevalancheConversationTurnWatermark,
  stableCodevalancheConversationTurnJson,
  type CodevalancheConversationAcceptedTurn,
  type CodevalancheConversationTurnBranchAnchor,
  type CodevalancheConversationTurnCanonicalMessage,
  type CodevalancheConversationTurnExecutedMetadata,
  type CodevalancheConversationTurnHashes,
  type CodevalancheConversationTurnProcessOwner,
  type CodevalancheConversationTurnProviderOpaqueReference,
  type CodevalancheConversationTurnReplayFact,
  type CodevalancheConversationTurnReservationHandle,
} from "./conversationTurnLedgerContract.ts"
import {
  type CodevalancheConversationTurnJournalState,
  type CodevalancheConversationTurnReservationState,
} from "./conversationTurnLedgerJournal.ts"
import { probeCodevalancheConversationTurnProcessOwner } from "./conversationTurnLedgerLease.ts"

export function findCodevalancheConversationTurnBoundReservation(
  state: CodevalancheConversationTurnJournalState,
  driverRunId: string,
  turnKey: string,
): CodevalancheConversationTurnReservationState | null {
  return [...state.reservations.values()].find((reservation) =>
    reservation.original.driverRunId === driverRunId || reservation.original.turnKey === turnKey
  ) ?? null
}

export function codevalancheConversationTurnReservationCanBeRecovered(
  reservation: CodevalancheConversationTurnReservationState,
): boolean {
  const ownerState = probeCodevalancheConversationTurnProcessOwner(reservation.owner)
  if (ownerState === "alive") return false
  if (ownerState === "dead") return true
  return Date.parse(reservation.expiresAt) <= Date.now()
}

export function projectCodevalancheConversationTurnBusy(reservation: CodevalancheConversationTurnReservationState): {
  state: "busy"
  driverRunId: string
  turnKey: string
  expiresAt: string
} {
  return {
    state: "busy",
    driverRunId: reservation.original.driverRunId,
    turnKey: reservation.original.turnKey,
    expiresAt: reservation.expiresAt,
  }
}

export function findCodevalancheConversationAcceptedTurn(
  state: CodevalancheConversationTurnJournalState,
  reservationId: string,
): CodevalancheConversationAcceptedTurn {
  const turn = state.acceptedTurns.find((candidate) => candidate.reservationId === reservationId)
  if (!turn) throw new CodevalancheConversationTurnLedgerError("ledger_corrupt", "accepted_projection_missing")
  return turn
}

export function sameCodevalancheConversationAcceptedPayload(
  turn: CodevalancheConversationAcceptedTurn,
  payload: {
    runId: string
    userMessage: CodevalancheConversationTurnCanonicalMessage
    assistantMessage: CodevalancheConversationTurnCanonicalMessage
    replayFacts: CodevalancheConversationTurnReplayFact[]
    hashes: CodevalancheConversationTurnHashes
    executed: CodevalancheConversationTurnExecutedMetadata
    providerOpaqueReference: CodevalancheConversationTurnProviderOpaqueReference | null
  },
): boolean {
  return stableCodevalancheConversationTurnJson({
    runId: turn.runId,
    userMessage: turn.userMessage,
    assistantMessage: turn.assistantMessage,
    replayFacts: turn.replayFacts,
    hashes: turn.hashes,
    executed: turn.executed,
    providerOpaqueReference: turn.providerOpaqueReference,
  }) === stableCodevalancheConversationTurnJson(payload)
}

export function assertCodevalancheConversationTurnHandle(
  handle: CodevalancheConversationTurnReservationHandle,
  identityHash: string,
): void {
  if (!handle || handle.identityHash !== identityHash) {
    throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "identity")
  }
  assertCanonicalIdentifier(handle.reservationId, "reservationId")
  assertCanonicalIdentifier(handle.driverRunId, "driverRunId")
  assertCanonicalIdentifier(handle.turnKey, "turnKey")
  if (handle.baseWatermark === null) {
    if (handle.baseRevision !== 0 || handle.baseDigest !== null) {
      throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "base")
    }
    return
  }
  const parsed = parseCodevalancheConversationTurnWatermark(handle.baseWatermark)
  if (parsed.revision !== handle.baseRevision || parsed.digest !== handle.baseDigest) {
    throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "base")
  }
}

export function sameCodevalancheConversationTurnProcessOwner(
  left: CodevalancheConversationTurnProcessOwner,
  right: CodevalancheConversationTurnProcessOwner,
): boolean {
  return left.pid === right.pid && left.host === right.host && left.processStartedAtMs === right.processStartedAtMs
}

export function sameCodevalancheConversationTurnBranchAnchor(
  left: CodevalancheConversationTurnBranchAnchor | null,
  right: CodevalancheConversationTurnBranchAnchor | null,
): boolean {
  return stableCodevalancheConversationTurnJson(left) === stableCodevalancheConversationTurnJson(right)
}
