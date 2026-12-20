import {
  CODEVALANCHE_CONVERSATION_TURN_LEDGER_VERSION,
  CodevalancheConversationTurnLedgerError,
  assertCanonicalIdentifier,
  assertCodevalancheConversationTurnCanonicalMessage,
  assertCodevalancheConversationTurnExecutedMetadata,
  assertCodevalancheConversationTurnHashes,
  assertCodevalancheConversationTurnIdentity,
  assertCodevalancheConversationTurnProviderOpaqueReference,
  assertCodevalancheConversationTurnReplayFacts,
  buildCodevalancheConversationTurnHashes,
  buildCodevalancheConversationTurnIdentityHash,
  CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
  type CodevalancheConversationTurnHashDomains,
  buildCodevalancheConversationTurnWatermark,
  parseCodevalancheConversationTurnWatermark,
  sha256CodevalancheConversationTurnJson,
  stableCodevalancheConversationTurnJson,
  type CodevalancheConversationAcceptedTurn,
  type CodevalancheConversationTurnBranchAnchor,
  type CodevalancheConversationTurnCanonicalMessage,
  type CodevalancheConversationTurnExecutedMetadata,
  type CodevalancheConversationTurnHashes,
  type CodevalancheConversationTurnIdentity,
  type CodevalancheConversationTurnProcessOwner,
  type CodevalancheConversationTurnProviderOpaqueReference,
  type CodevalancheConversationTurnReplayFact,
  type CodevalancheConversationTurnReservationHandle,
  type CodevalancheConversationTurnReservationView,
} from "./conversationTurnLedgerContract.ts"

type RecordBase = {
  v: 1
  rev: number
  type: "initialized" | "reserved" | "recovered" | "aborted" | "accepted"
  at: string
  identity: CodevalancheConversationTurnIdentity
  identityHash: string
  prevDigest: string | null
  digest: string
}

type ConversationTurnInitializedRecord = RecordBase & {
  type: "initialized"
  branchAnchor: CodevalancheConversationTurnBranchAnchor | null
}

type ConversationTurnReservedRecord = RecordBase & {
  type: "reserved"
  reservationId: string
  driverRunId: string
  turnKey: string
  baseRevision: number
  baseDigest: string | null
  baseWatermark: string | null
  owner: CodevalancheConversationTurnProcessOwner
  expiresAt: string
}

type ConversationTurnRecoveredRecord = RecordBase & {
  type: "recovered"
  reservationId: string
  driverRunId: string
  turnKey: string
  owner: CodevalancheConversationTurnProcessOwner
  expiresAt: string
}

type ConversationTurnAbortedRecord = RecordBase & {
  type: "aborted"
  reservationId: string
  driverRunId: string
  turnKey: string
  reason: "caller" | "stale_recovered"
}

type ConversationTurnAcceptedRecord = RecordBase & {
  type: "accepted"
  reservationId: string
  driverRunId: string
  runId: string
  turnKey: string
  baseRevision: number
  baseDigest: string | null
  parentWatermark: string | null
  userMessage: CodevalancheConversationTurnCanonicalMessage
  assistantMessage: CodevalancheConversationTurnCanonicalMessage
  replayFacts: CodevalancheConversationTurnReplayFact[]
  hashes: CodevalancheConversationTurnHashes
  executed: CodevalancheConversationTurnExecutedMetadata
  providerOpaqueReference: CodevalancheConversationTurnProviderOpaqueReference | null
}

export type CodevalancheConversationTurnLedgerRecord =
  | ConversationTurnInitializedRecord
  | ConversationTurnReservedRecord
  | ConversationTurnRecoveredRecord
  | ConversationTurnAbortedRecord
  | ConversationTurnAcceptedRecord

export type CodevalancheConversationTurnReservationState = {
  original: ConversationTurnReservedRecord
  owner: CodevalancheConversationTurnProcessOwner
  expiresAt: string
  terminal: ConversationTurnAcceptedRecord | ConversationTurnAbortedRecord | null
}

export type CodevalancheConversationTurnJournalState = {
  records: CodevalancheConversationTurnLedgerRecord[]
  initialized: ConversationTurnInitializedRecord | null
  acceptedTurns: CodevalancheConversationAcceptedTurn[]
  reservations: Map<string, CodevalancheConversationTurnReservationState>
  activeReservation: CodevalancheConversationTurnReservationState | null
  journalRevision: number
  journalDigest: string | null
  repairedTornTail: boolean
  stableBytes: Buffer
}

type GeneratedRecordKey = "v" | "rev" | "at" | "identity" | "identityHash" | "prevDigest" | "digest"

export type CodevalancheConversationTurnNewRecord =
  | Omit<ConversationTurnInitializedRecord, GeneratedRecordKey>
  | Omit<ConversationTurnReservedRecord, GeneratedRecordKey>
  | Omit<ConversationTurnRecoveredRecord, GeneratedRecordKey>
  | Omit<ConversationTurnAbortedRecord, GeneratedRecordKey>
  | Omit<ConversationTurnAcceptedRecord, GeneratedRecordKey>

export function parseCodevalancheConversationTurnJournal(input: {
  bytes: Buffer
  identity: CodevalancheConversationTurnIdentity
  identityHash: string
  /** The set the ledger at this location was written under. */
  domains?: CodevalancheConversationTurnHashDomains
}): CodevalancheConversationTurnJournalState {
  const domains = input.domains ?? CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS
  const stableBytes = stripTornTail(input.bytes)
  const repairedTornTail = stableBytes.byteLength !== input.bytes.byteLength
  const source = stableBytes.toString("utf8")
  const lines = source ? source.slice(0, -1).split("\n") : []
  const state = emptyState(stableBytes, repairedTornTail)
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index]) corrupt(`blank_line:${index + 1}`)
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[index]!)
    } catch {
      corrupt(`invalid_json:${index + 1}`)
    }
    applyRecord(state, parseRecord(parsed, input.identity, input.identityHash, index + 1, domains))
  }
  return state
}

export function buildCodevalancheConversationTurnRecord(input: {
  state: CodevalancheConversationTurnJournalState
  identity: CodevalancheConversationTurnIdentity
  identityHash: string
  event: CodevalancheConversationTurnNewRecord
  at: string
}): { record: CodevalancheConversationTurnLedgerRecord; line: Buffer } {
  const unsigned = {
    v: CODEVALANCHE_CONVERSATION_TURN_LEDGER_VERSION,
    rev: input.state.journalRevision + 1,
    ...input.event,
    at: input.at,
    identity: input.identity,
    identityHash: input.identityHash,
    prevDigest: input.state.journalDigest,
  }
  const digest = recordDigest(unsigned)
  const record = { ...unsigned, digest } as CodevalancheConversationTurnLedgerRecord
  return { record, line: Buffer.from(`${stableCodevalancheConversationTurnJson(record)}\n`, "utf8") }
}

export function projectCodevalancheConversationTurnReservation(
  reservation: CodevalancheConversationTurnReservationState,
  identityHash: string,
): CodevalancheConversationTurnReservationView {
  const original = reservation.original
  return {
    handle: {
      identityHash,
      reservationId: original.reservationId,
      driverRunId: original.driverRunId,
      turnKey: original.turnKey,
      baseRevision: original.baseRevision,
      baseDigest: original.baseDigest,
      baseWatermark: original.baseWatermark,
    },
    owner: reservation.owner,
    reservedAt: original.at,
    expiresAt: reservation.expiresAt,
  }
}

export function effectiveCodevalancheConversationTurnHead(
  state: CodevalancheConversationTurnJournalState,
): string | null {
  return state.acceptedTurns.at(-1)?.watermark ?? state.initialized?.branchAnchor?.sourceWatermark ?? null
}

export function codevalancheConversationTurnHeadParts(watermark: string | null): {
  revision: number
  digest: string | null
} {
  return watermark ? parseCodevalancheConversationTurnWatermark(watermark) : { revision: 0, digest: null }
}

export function applyCodevalancheConversationTurnRecord(
  state: CodevalancheConversationTurnJournalState,
  record: CodevalancheConversationTurnLedgerRecord,
  line: Buffer,
): CodevalancheConversationTurnJournalState {
  const next = cloneState(state, Buffer.concat([state.stableBytes, line]))
  applyRecord(next, record)
  return next
}

export function sameCodevalancheConversationTurnHandle(
  handle: CodevalancheConversationTurnReservationHandle,
  reservation: CodevalancheConversationTurnReservationState,
  identityHash: string,
): boolean {
  const original = reservation.original
  return handle.identityHash === identityHash &&
    handle.reservationId === original.reservationId &&
    handle.driverRunId === original.driverRunId &&
    handle.turnKey === original.turnKey &&
    handle.baseRevision === original.baseRevision &&
    handle.baseDigest === original.baseDigest &&
    handle.baseWatermark === original.baseWatermark
}

function applyRecord(
  state: CodevalancheConversationTurnJournalState,
  record: CodevalancheConversationTurnLedgerRecord,
): void {
  if (record.rev !== state.journalRevision + 1 || record.prevDigest !== state.journalDigest) {
    corrupt(`chain_position:${record.rev}`)
  }
  if (record.type === "initialized") {
    if (state.records.length !== 0 || state.initialized) corrupt("duplicate_initialization")
    state.initialized = record
  } else if (!state.initialized) {
    corrupt("missing_initialization")
  } else if (record.type === "reserved") {
    applyReservation(state, record)
  } else if (record.type === "recovered") {
    const reservation = requireActiveReservation(state, record)
    reservation.owner = record.owner
    reservation.expiresAt = record.expiresAt
  } else if (record.type === "aborted") {
    const reservation = requireActiveReservation(state, record)
    reservation.terminal = record
    state.activeReservation = null
  } else {
    const reservation = requireActiveReservation(state, record)
    if (state.acceptedTurns.some((turn) => turn.runId === record.runId)) {
      corrupt(`duplicate_terminal_run:${record.rev}`)
    }
    if (
      record.baseRevision !== reservation.original.baseRevision ||
      record.baseDigest !== reservation.original.baseDigest ||
      record.parentWatermark !== reservation.original.baseWatermark ||
      effectiveCodevalancheConversationTurnHead(state) !== record.parentWatermark
    ) corrupt(`accepted_cas:${record.rev}`)
    reservation.terminal = record
    state.activeReservation = null
    state.acceptedTurns.push(toAcceptedTurn(record))
  }
  state.records.push(record)
  state.journalRevision = record.rev
  state.journalDigest = record.digest
}

function applyReservation(
  state: CodevalancheConversationTurnJournalState,
  record: ConversationTurnReservedRecord,
): void {
  if (state.activeReservation) corrupt(`parallel_reservation:${record.rev}`)
  if (state.reservations.has(record.reservationId)) corrupt(`duplicate_reservation:${record.reservationId}`)
  for (const reservation of state.reservations.values()) {
    if (
      reservation.original.driverRunId === record.driverRunId ||
      reservation.original.turnKey === record.turnKey
    ) corrupt(`duplicate_run_binding:${record.rev}`)
  }
  const head = effectiveCodevalancheConversationTurnHead(state)
  const parts = codevalancheConversationTurnHeadParts(head)
  if (
    record.baseWatermark !== head ||
    record.baseRevision !== parts.revision ||
    record.baseDigest !== parts.digest
  ) corrupt(`reservation_cas:${record.rev}`)
  const reservation = { original: record, owner: record.owner, expiresAt: record.expiresAt, terminal: null }
  state.reservations.set(record.reservationId, reservation)
  state.activeReservation = reservation
}

function requireActiveReservation(
  state: CodevalancheConversationTurnJournalState,
  record: ConversationTurnRecoveredRecord | ConversationTurnAbortedRecord | ConversationTurnAcceptedRecord,
): CodevalancheConversationTurnReservationState {
  const reservation = state.reservations.get(record.reservationId)
  if (
    !reservation ||
    reservation.terminal ||
    state.activeReservation !== reservation ||
    reservation.original.driverRunId !== record.driverRunId ||
    reservation.original.turnKey !== record.turnKey
  ) corrupt(`invalid_reservation_transition:${record.rev}`)
  return reservation!
}

function parseRecord(
  value: unknown,
  expectedIdentity: CodevalancheConversationTurnIdentity,
  expectedIdentityHash: string,
  line: number,
  domains: CodevalancheConversationTurnHashDomains,
): CodevalancheConversationTurnLedgerRecord {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) corrupt(`record_shape:${line}`)
    const candidate = value as Record<string, unknown>
    if (
      line === 1 &&
      Number.isSafeInteger(candidate.rev) &&
      (candidate.rev as number) > 1
    ) {
      corrupt(`ledger_trim_unsupported:${candidate.rev}`)
    }
    if (candidate.v !== 1 || candidate.rev !== line || typeof candidate.type !== "string") corrupt(`record_header:${line}`)
    const identity = assertCodevalancheConversationTurnIdentity(candidate.identity as CodevalancheConversationTurnIdentity)
    if (!sameIdentity(identity, expectedIdentity) || candidate.identityHash !== expectedIdentityHash) {
      throw new CodevalancheConversationTurnLedgerError("ledger_identity_mismatch", `line_${line}`)
    }
    if (buildCodevalancheConversationTurnIdentityHash(identity, domains) !== candidate.identityHash) corrupt(`identity_hash:${line}`)
    if (typeof candidate.digest !== "string" || !/^[a-f0-9]{64}$/.test(candidate.digest)) corrupt(`digest:${line}`)
    const { digest, ...unsigned } = candidate
    if (recordDigest(unsigned, domains) !== digest) corrupt(`checksum:${line}`)
    validateCommon(candidate, line)
    validateEvent(candidate, line)
    return candidate as CodevalancheConversationTurnLedgerRecord
  } catch (error) {
    if (error instanceof CodevalancheConversationTurnLedgerError && error.code === "ledger_identity_mismatch") throw error
    if (error instanceof CodevalancheConversationTurnLedgerError && error.code === "ledger_corrupt") throw error
    corrupt(`validation:${line}`)
  }
}

function validateCommon(record: Record<string, unknown>, line: number): void {
  if (!Number.isSafeInteger(record.rev) || (record.rev as number) <= 0) corrupt(`revision:${line}`)
  if (typeof record.at !== "string" || !Number.isFinite(Date.parse(record.at))) corrupt(`at:${line}`)
  if (record.prevDigest !== null && (typeof record.prevDigest !== "string" || !/^[a-f0-9]{64}$/.test(record.prevDigest))) {
    corrupt(`prev_digest:${line}`)
  }
}

function validateEvent(record: Record<string, unknown>, line: number): void {
  if (record.type === "initialized") {
    if (record.branchAnchor !== null) validateBranchAnchor(record.branchAnchor, line)
    return
  }
  assertCanonicalIdentifier(record.reservationId, "reservationId")
  assertCanonicalIdentifier(record.driverRunId, "driverRunId")
  assertCanonicalIdentifier(record.turnKey, "turnKey")
  if (record.type === "reserved") {
    validateBase(record, line)
    validateOwner(record.owner, line)
    if (typeof record.expiresAt !== "string" || !Number.isFinite(Date.parse(record.expiresAt))) corrupt(`expires:${line}`)
  } else if (record.type === "recovered") {
    validateOwner(record.owner, line)
    if (typeof record.expiresAt !== "string" || !Number.isFinite(Date.parse(record.expiresAt))) corrupt(`expires:${line}`)
  } else if (record.type === "aborted") {
    if (record.reason !== "caller" && record.reason !== "stale_recovered") corrupt(`abort_reason:${line}`)
  } else if (record.type === "accepted") {
    assertCanonicalIdentifier(record.runId, "runId")
    validateBase({
      baseRevision: record.baseRevision,
      baseDigest: record.baseDigest,
      baseWatermark: record.parentWatermark,
    }, line)
    assertCodevalancheConversationTurnHashes(record.hashes as CodevalancheConversationTurnHashes)
    const userMessage = assertCodevalancheConversationTurnCanonicalMessage(
      record.userMessage as CodevalancheConversationTurnCanonicalMessage,
      "userMessage",
    )
    const assistantMessage = assertCodevalancheConversationTurnCanonicalMessage(
      record.assistantMessage as CodevalancheConversationTurnCanonicalMessage,
      "assistantMessage",
    )
    const replayFacts = assertCodevalancheConversationTurnReplayFacts(
      record.replayFacts as CodevalancheConversationTurnReplayFact[],
    )
    const derivedHashes = buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts })
    if (stableCodevalancheConversationTurnJson(derivedHashes) !== stableCodevalancheConversationTurnJson(record.hashes)) {
      corrupt(`content_hash_mismatch:${line}`)
    }
    assertCodevalancheConversationTurnExecutedMetadata(record.executed as CodevalancheConversationTurnExecutedMetadata)
    assertCodevalancheConversationTurnProviderOpaqueReference(
      record.providerOpaqueReference as CodevalancheConversationTurnProviderOpaqueReference | null,
    )
  } else {
    corrupt(`record_type:${line}`)
  }
}

function validateBase(record: Record<string, unknown>, line: number): void {
  if (!Number.isSafeInteger(record.baseRevision) || (record.baseRevision as number) < 0) corrupt(`base_revision:${line}`)
  if (record.baseWatermark === null) {
    if (record.baseRevision !== 0 || record.baseDigest !== null) corrupt(`null_base:${line}`)
    return
  }
  if (typeof record.baseWatermark !== "string") corrupt(`base_watermark:${line}`)
  const parsed = parseCodevalancheConversationTurnWatermark(record.baseWatermark as string)
  if (parsed.revision !== record.baseRevision || parsed.digest !== record.baseDigest) corrupt(`base_tuple:${line}`)
}

function validateOwner(owner: unknown, line: number): void {
  const value = owner as Partial<CodevalancheConversationTurnProcessOwner> | null
  if (
    !value || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0 ||
    typeof value.host !== "string" || !value.host ||
    typeof value.processStartedAtMs !== "number" || !Number.isFinite(value.processStartedAtMs)
  ) corrupt(`owner:${line}`)
}

function validateBranchAnchor(anchor: unknown, line: number): void {
  const value = anchor as Partial<CodevalancheConversationTurnBranchAnchor> | null
  if (!value) corrupt(`branch_anchor:${line}`)
  assertCodevalancheConversationTurnIdentity(value!.sourceIdentity as CodevalancheConversationTurnIdentity)
  parseCodevalancheConversationTurnWatermark(value!.sourceWatermark as string)
}

function toAcceptedTurn(record: ConversationTurnAcceptedRecord): CodevalancheConversationAcceptedTurn {
  return {
    revision: record.rev,
    watermark: buildCodevalancheConversationTurnWatermark(record.rev, record.digest),
    parentWatermark: record.parentWatermark,
    reservationId: record.reservationId,
    driverRunId: record.driverRunId,
    runId: record.runId,
    turnKey: record.turnKey,
    acceptedAt: record.at,
    userMessage: record.userMessage,
    assistantMessage: record.assistantMessage,
    replayFacts: record.replayFacts,
    hashes: record.hashes,
    executed: record.executed,
    providerOpaqueReference: record.providerOpaqueReference,
  }
}

export function buildCodevalancheConversationTurnRecordDigest(
  unsigned: unknown,
  domains: CodevalancheConversationTurnHashDomains = CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
): string {
  return sha256CodevalancheConversationTurnJson([domains.record, unsigned])
}

const recordDigest = buildCodevalancheConversationTurnRecordDigest

function stripTornTail(bytes: Buffer): Buffer {
  if (bytes.byteLength === 0 || bytes.at(-1) === 0x0a) return bytes
  const lastNewline = bytes.lastIndexOf(0x0a)
  const tail = bytes.subarray(lastNewline + 1)
  try {
    JSON.parse(tail.toString("utf8"))
    return Buffer.concat([bytes, Buffer.from("\n", "utf8")])
  } catch {
    // An incomplete final JSON value is the only recoverable torn-tail shape.
  }
  return lastNewline < 0 ? Buffer.alloc(0) : bytes.subarray(0, lastNewline + 1)
}

function emptyState(stableBytes: Buffer, repairedTornTail: boolean): CodevalancheConversationTurnJournalState {
  return {
    records: [],
    initialized: null,
    acceptedTurns: [],
    reservations: new Map(),
    activeReservation: null,
    journalRevision: 0,
    journalDigest: null,
    repairedTornTail,
    stableBytes,
  }
}

function cloneState(state: CodevalancheConversationTurnJournalState, stableBytes: Buffer): CodevalancheConversationTurnJournalState {
  const reservations = new Map<string, CodevalancheConversationTurnReservationState>()
  for (const [key, value] of state.reservations) reservations.set(key, { ...value })
  const activeId = state.activeReservation?.original.reservationId
  return {
    ...state,
    records: [...state.records],
    acceptedTurns: [...state.acceptedTurns],
    reservations,
    activeReservation: activeId ? reservations.get(activeId) ?? null : null,
    stableBytes,
  }
}

function sameIdentity(left: CodevalancheConversationTurnIdentity, right: CodevalancheConversationTurnIdentity): boolean {
  return left.tenantId === right.tenantId &&
    left.workspaceId === right.workspaceId &&
    left.conversationId === right.conversationId
}

function corrupt(detail: string): never {
  throw new CodevalancheConversationTurnLedgerError("ledger_corrupt", detail)
}
