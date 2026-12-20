import { createHash, randomUUID } from "node:crypto"
import { access, readFile } from "node:fs/promises"

import {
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
  CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  parseCodevalancheConversationTurnWatermark,
  stableCodevalancheConversationTurnJson,
  type CodevalancheConversationAcceptedTurn,
  type CodevalancheConversationTurnBranchAnchor,
  type CodevalancheConversationTurnCanonicalMessage,
  type CodevalancheConversationTurnExecutedMetadata,
  type CodevalancheConversationTurnHashes,
  type CodevalancheConversationTurnIdentity,
  type CodevalancheConversationTurnLedgerSnapshot,
  type CodevalancheConversationTurnProviderOpaqueReference,
  type CodevalancheConversationTurnReplayFact,
  type CodevalancheConversationTurnReservationHandle,
} from "./conversationTurnLedgerContract.ts"
import {
  applyCodevalancheConversationTurnRecord,
  buildCodevalancheConversationTurnRecord,
  codevalancheConversationTurnHeadParts,
  effectiveCodevalancheConversationTurnHead,
  parseCodevalancheConversationTurnJournal,
  projectCodevalancheConversationTurnReservation,
  sameCodevalancheConversationTurnHandle,
  type CodevalancheConversationTurnJournalState,
  type CodevalancheConversationTurnNewRecord,
} from "./conversationTurnLedgerJournal.ts"
import {
  ensureCodevalancheConversationTurnLedgerFile,
  readCodevalancheConversationTurnLedgerBytes,
  replaceCodevalancheConversationTurnLedgerAtomically,
  resolveCodevalancheConversationTurnLedgerPaths,
  type CodevalancheConversationTurnLedgerPaths,
} from "./conversationTurnLedgerIo.ts"
import {
  publishCanonicalCodevalancheConversationTurnLedger,
} from "./conversationTurnLedgerDomainMigration.ts"
import {
  acquireCodevalancheConversationTurnLedgerLease,
  getCodevalancheConversationTurnProcessOwner,
  type CodevalancheConversationTurnLedgerLeaseHolder,
} from "./conversationTurnLedgerLease.ts"
import {
  assertCodevalancheConversationTurnHandle,
  codevalancheConversationTurnReservationCanBeRecovered,
  findCodevalancheConversationAcceptedTurn,
  findCodevalancheConversationTurnBoundReservation,
  projectCodevalancheConversationTurnBusy,
  sameCodevalancheConversationAcceptedPayload,
  sameCodevalancheConversationTurnBranchAnchor,
  sameCodevalancheConversationTurnProcessOwner,
} from "./conversationTurnLedgerStoreSupport.ts"
import { projectCodevalancheConversationTurnSnapshot } from "./conversationTurnLedgerSnapshots.ts"

import {
  createCodevalancheVersionedMemo,
  deepFreezeCodevalancheMemoValue,
  estimateCodevalancheMemoValueBytes,
  sharedCodevalancheVersionedMemo,
} from "./workspaceVersionedMemo.ts"

const DEFAULT_RESERVATION_TTL_MS = 5 * 60_000
const OPERATION_LEASE_STALE_MS = 10_000

type CodevalancheConversationTurnReserveResult =
  | { state: "reserved" | "replayed" | "recovered"; handle: CodevalancheConversationTurnReservationHandle }
  | { state: "accepted"; turn: CodevalancheConversationAcceptedTurn }
  | { state: "busy"; driverRunId: string; turnKey: string; expiresAt: string }

type CodevalancheConversationTurnAcceptInput = {
  handle: CodevalancheConversationTurnReservationHandle
  runId: string
  userMessage: CodevalancheConversationTurnCanonicalMessage
  assistantMessage: CodevalancheConversationTurnCanonicalMessage
  replayFacts?: CodevalancheConversationTurnReplayFact[]
  hashes: CodevalancheConversationTurnHashes
  executed: CodevalancheConversationTurnExecutedMetadata
  providerOpaqueReference?: CodevalancheConversationTurnProviderOpaqueReference | null
}

export type CodevalancheConversationTurnLedger = {
  readonly identity: CodevalancheConversationTurnIdentity
  readonly identityHash: string
  readonly ledgerFile: string
  initialize(input?: { branchAnchor?: CodevalancheConversationTurnBranchAnchor | null }): Promise<CodevalancheConversationTurnLedgerSnapshot>
  reserve(input: { driverRunId: string; turnKey: string }): Promise<CodevalancheConversationTurnReserveResult>
  accept(input: CodevalancheConversationTurnAcceptInput): Promise<{
    state: "accepted" | "replayed"
    turn: CodevalancheConversationAcceptedTurn
  }>
  abort(input: { handle: CodevalancheConversationTurnReservationHandle }): Promise<{ state: "aborted" | "replayed" }>
  readSnapshot(): Promise<CodevalancheConversationTurnLedgerSnapshot>
  queryDelta(input?: { afterWatermark?: string | null }): Promise<{
    fromWatermark: string | null
    toWatermark: string | null
    turns: CodevalancheConversationAcceptedTurn[]
  }>
}

/**
 * Read-only projection seam for consumers that need canonical evidence but
 * must not create a ledger as a side effect. Missing/empty ledgers return
 * null; malformed ledgers throw so callers can fail closed.
 */
export function readExistingServerConversationTurnLedgerSnapshot(input: {
  rootDir: string
  identity: CodevalancheConversationTurnIdentity
}): CodevalancheConversationTurnLedgerSnapshot | null {
  const identity = assertCodevalancheConversationTurnIdentity(input.identity)
  // A pre-rename ledger is published canonically before anything reads it, so
  // every path below sees exactly one domain set.
  publishCanonicalCodevalancheConversationTurnLedger({ rootDir: input.rootDir, identity })
  const identityHash = buildCodevalancheConversationTurnIdentityHash(identity)
  const paths = resolveCodevalancheConversationTurnLedgerPaths({ rootDir: input.rootDir, identity })
  const bytes = readCodevalancheConversationTurnLedgerBytes(paths.ledgerFile)
  if (bytes.byteLength === 0) return null
  const state = parseCodevalancheConversationTurnJournal({ bytes, identity, identityHash })
  return projectCodevalancheConversationTurnSnapshot({ identity, identityHash, state })
}

type SnapshotRequest = {
  rootDir: string
  identity: CodevalancheConversationTurnIdentity
}
type VersionedSnapshot = { snapshot: CodevalancheConversationTurnLedgerSnapshot | null; version: string }

/**
 * `readExistingServerConversationTurnLedgerSnapshot`, VERIFIED ONCE PER CONTENT.
 *
 * The transcript asks for the canonical evidence of a conversation on every
 * page it reads, and the full verification -- every record re-parsed, every
 * digest of the chain recomputed -- cost 78 ms per page on a 1 000-turn
 * journal (2026-10-07), so a thread paid for it once per 120 entries. The
 * bytes are still read and hashed on every call, and any byte that differs is
 * a new verification of the whole journal: what is reused is only the verified
 * projection of bytes already verified, keyed on their SHA-256 -- the same
 * discipline as the ledgers' own read cache. A journal that does not verify
 * throws, every time, and is never kept. The shared snapshot is frozen. Its
 * cost is its estimated heap size, and a journal larger than the shared budget
 * is kept alone rather than re-verified on every page (`workspaceVersionedMemo.ts`).
 */
export function readExistingServerConversationTurnLedgerSnapshotVersioned(
  input: SnapshotRequest,
): VersionedSnapshot
export function readExistingServerConversationTurnLedgerSnapshotVersioned(
  input: SnapshotRequest,
  io: "async",
): Promise<VersionedSnapshot>
export function readExistingServerConversationTurnLedgerSnapshotVersioned(
  input: SnapshotRequest,
  io?: "async",
): VersionedSnapshot | Promise<VersionedSnapshot> {
  if (io === "async") return readExistingServerConversationTurnLedgerSnapshotVersionedAsync(input)
  const identity = assertCodevalancheConversationTurnIdentity(input.identity)
  const identityHash = buildCodevalancheConversationTurnIdentityHash(identity)
  const paths = resolveCodevalancheConversationTurnLedgerPaths({ rootDir: input.rootDir, identity })
  let bytes = readCodevalancheConversationTurnLedgerBytes(paths.ledgerFile)
  if (bytes.byteLength === 0) {
    // Only an empty canonical journal can have a pre-rename one to publish (the
    // migration returns at once on a non-empty one), so a present journal is
    // read once per call instead of twice.
    publishCanonicalCodevalancheConversationTurnLedger({ rootDir: input.rootDir, identity })
    bytes = readCodevalancheConversationTurnLedgerBytes(paths.ledgerFile)
  }
  return projectVerifiedSnapshot({ bytes, identity, identityHash, ledgerFile: paths.ledgerFile })
}

/**
 * Transcript observation uses promise-based I/O for canonical and missing
 * journals. A legacy journal still goes through the original publisher so it
 * keeps the same atomic publication and backward-compatibility guarantees.
 */
async function readExistingServerConversationTurnLedgerSnapshotVersionedAsync(
  input: SnapshotRequest,
): Promise<VersionedSnapshot> {
  const identity = assertCodevalancheConversationTurnIdentity(input.identity)
  const paths = resolveCodevalancheConversationTurnLedgerPaths({ rootDir: input.rootDir, identity })
  let bytes = await readExistingLedgerBytes(paths.ledgerFile)
  if (bytes.byteLength === 0) {
    const legacy = resolveCodevalancheConversationTurnLedgerPaths({
      rootDir: input.rootDir,
      identity,
      domains: CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
    })
    if (legacy.ledgerFile !== paths.ledgerFile && await journalExists(legacy.ledgerFile)) {
      publishCanonicalCodevalancheConversationTurnLedger({ rootDir: input.rootDir, identity })
    }
    bytes = await readExistingLedgerBytes(paths.ledgerFile)
  }
  return projectVerifiedSnapshot({ bytes, identity, identityHash: paths.identityHash, ledgerFile: paths.ledgerFile })
}

async function journalExists(ledgerFile: string): Promise<boolean> {
  try {
    await access(/*turbopackIgnore: true*/ ledgerFile)
    return true
  } catch {
    // As with the synchronous reader's existence check, no observable path
    // means there is no journal to open.
    return false
  }
}

async function readExistingLedgerBytes(ledgerFile: string): Promise<Buffer> {
  return await journalExists(ledgerFile)
    ? readFile(/*turbopackIgnore: true*/ ledgerFile)
    : Buffer.alloc(0)
}

function projectVerifiedSnapshot(input: {
  bytes: Buffer
  identity: CodevalancheConversationTurnIdentity
  identityHash: string
  ledgerFile: string
}): { snapshot: CodevalancheConversationTurnLedgerSnapshot | null; version: string } {
  const { bytes, identity, identityHash, ledgerFile } = input
  if (bytes.byteLength === 0) return { snapshot: null, version: "absent" }
  const version = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  const slot = `${ledgerFile}\u0000${identityHash}`
  const known = verifiedSnapshots.get(slot, version)
  if (known) return { snapshot: known, version }
  const state = parseCodevalancheConversationTurnJournal({ bytes, identity, identityHash })
  turnJournalVerifications += 1
  const snapshot = deepFreezeCodevalancheMemoValue(projectCodevalancheConversationTurnSnapshot({ identity, identityHash, state }))
  verifiedSnapshots.set(slot, version, snapshot, estimateCodevalancheMemoValueBytes(snapshot))
  return { snapshot, version }
}

/** The shared memo of verified journal snapshots, by name (`withCodevalancheVersionedMemoLimitsForTest`). */
export const CODEVALANCHE_CONVERSATION_TURN_SNAPSHOT_MEMO = "conversationTurnSnapshots"
const verifiedSnapshots = sharedCodevalancheVersionedMemo(CODEVALANCHE_CONVERSATION_TURN_SNAPSHOT_MEMO, () =>
  createCodevalancheVersionedMemo<CodevalancheConversationTurnLedgerSnapshot>({
    maxSlots: 16,
    maxCost: 32 * 1024 * 1024,
    maxValueCost: 256 * 1024 * 1024,
    idleMs: 10 * 60_000,
  }))
let turnJournalVerifications = 0

/** How many complete journal verifications `…SnapshotVersioned` has made in this process (growth tests). */
export function countCodevalancheConversationTurnJournalVerifications(): number {
  return turnJournalVerifications
}

/**
 * Server-owned ledger seam. Callers never supply a base revision or digest:
 * reservation captures the canonical head and acceptance CASes against it.
 */
export function createServerConversationTurnLedger(input: {
  rootDir: string
  identity: CodevalancheConversationTurnIdentity
  reservationTtlMs?: number
}): CodevalancheConversationTurnLedger {
  const identity = assertCodevalancheConversationTurnIdentity(input.identity)
  publishCanonicalCodevalancheConversationTurnLedger({ rootDir: input.rootDir, identity })
  const identityHash = buildCodevalancheConversationTurnIdentityHash(identity)
  const paths = resolveCodevalancheConversationTurnLedgerPaths({ rootDir: input.rootDir, identity })
  const reservationTtlMs = input.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS
  if (!Number.isSafeInteger(reservationTtlMs) || reservationTtlMs < 10 || reservationTtlMs > 24 * 60 * 60_000) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "reservationTtlMs")
  }
  const readSnapshot = () => withLedgerLease(paths, identity, identityHash, async (context) =>
    projectCodevalancheConversationTurnSnapshot({ identity, identityHash, state: context.state }))

  return {
    identity,
    identityHash,
    ledgerFile: paths.ledgerFile,
    async initialize(options) {
      const requestedAnchor = normalizeBranchAnchor(options?.branchAnchor ?? null)
      return withLedgerLease(paths, identity, identityHash, async (context) => {
        let state = context.state
        if (!state.initialized) {
          if (requestedAnchor) await verifyBranchAnchor(paths.rootDir, identity, requestedAnchor)
          state = context.append(state, {
            type: "initialized",
            branchAnchor: requestedAnchor,
          })
        } else if (!sameCodevalancheConversationTurnBranchAnchor(state.initialized.branchAnchor, requestedAnchor)) {
          throw new CodevalancheConversationTurnLedgerError("branch_anchor_conflict")
        }
        return projectCodevalancheConversationTurnSnapshot({ identity, identityHash, state })
      })
    },
    async reserve(reservationInput) {
      const driverRunId = assertCanonicalIdentifier(reservationInput.driverRunId, "driverRunId")
      const turnKey = assertCanonicalIdentifier(reservationInput.turnKey, "turnKey")
      return withLedgerLease(paths, identity, identityHash, async (context) => {
        let state = context.state
        if (!state.initialized) {
          state = context.append(state, { type: "initialized", branchAnchor: null })
        }
        const prior = findCodevalancheConversationTurnBoundReservation(state, driverRunId, turnKey)
        if (prior) {
          if (prior.original.driverRunId !== driverRunId || prior.original.turnKey !== turnKey) {
            throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "run_binding")
          }
          if (prior.terminal?.type === "accepted") {
            return { state: "accepted", turn: findCodevalancheConversationAcceptedTurn(state, prior.original.reservationId) } as const
          }
          if (prior.terminal) {
            throw new CodevalancheConversationTurnLedgerError("reservation_not_active", "aborted")
          }
          const currentOwner = getCodevalancheConversationTurnProcessOwner()
          if (sameCodevalancheConversationTurnProcessOwner(prior.owner, currentOwner)) {
            return {
              state: "replayed",
              handle: projectCodevalancheConversationTurnReservation(prior, identityHash).handle,
            } as const
          }
          if (!codevalancheConversationTurnReservationCanBeRecovered(prior)) {
            return projectCodevalancheConversationTurnBusy(prior)
          }
          const expiresAt = new Date(Date.now() + reservationTtlMs).toISOString()
          state = context.append(state, {
            type: "recovered",
            reservationId: prior.original.reservationId,
            driverRunId,
            turnKey,
            owner: currentOwner,
            expiresAt,
          })
          const recovered = state.reservations.get(prior.original.reservationId)!
          return {
            state: "recovered",
            handle: projectCodevalancheConversationTurnReservation(recovered, identityHash).handle,
          } as const
        }

        if (state.activeReservation) {
          if (!codevalancheConversationTurnReservationCanBeRecovered(state.activeReservation)) {
            return projectCodevalancheConversationTurnBusy(state.activeReservation)
          }
          const active = state.activeReservation
          state = context.append(state, {
            type: "aborted",
            reservationId: active.original.reservationId,
            driverRunId: active.original.driverRunId,
            turnKey: active.original.turnKey,
            reason: "stale_recovered",
          })
        }

        const baseWatermark = effectiveCodevalancheConversationTurnHead(state)
        const base = codevalancheConversationTurnHeadParts(baseWatermark)
        const owner = getCodevalancheConversationTurnProcessOwner()
        const reservationId = randomUUID()
        state = context.append(state, {
          type: "reserved",
          reservationId,
          driverRunId,
          turnKey,
          baseRevision: base.revision,
          baseDigest: base.digest,
          baseWatermark,
          owner,
          expiresAt: new Date(Date.now() + reservationTtlMs).toISOString(),
        })
        const reserved = state.reservations.get(reservationId)!
        return {
          state: "reserved",
          handle: projectCodevalancheConversationTurnReservation(reserved, identityHash).handle,
        } as const
      })
    },
    async accept(acceptInput) {
      const runId = assertCanonicalIdentifier(acceptInput.runId, "runId")
      const userMessage = assertCodevalancheConversationTurnCanonicalMessage(acceptInput.userMessage, "userMessage")
      const assistantMessage = assertCodevalancheConversationTurnCanonicalMessage(
        acceptInput.assistantMessage,
        "assistantMessage",
      )
      const replayFacts = assertCodevalancheConversationTurnReplayFacts(acceptInput.replayFacts)
      const hashes = assertCodevalancheConversationTurnHashes(acceptInput.hashes)
      const derivedHashes = buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts })
      if (stableCodevalancheConversationTurnJson(hashes) !== stableCodevalancheConversationTurnJson(derivedHashes)) {
        throw new CodevalancheConversationTurnLedgerError("invalid_input", "content_hash_mismatch")
      }
      const executed = assertCodevalancheConversationTurnExecutedMetadata(acceptInput.executed)
      const providerOpaqueReference = assertCodevalancheConversationTurnProviderOpaqueReference(
        acceptInput.providerOpaqueReference,
      )
      assertCodevalancheConversationTurnHandle(acceptInput.handle, identityHash)
      return withLedgerLease(paths, identity, identityHash, async (context) => {
        const state = context.state
        const reservation = state.reservations.get(acceptInput.handle.reservationId)
        if (!reservation) throw new CodevalancheConversationTurnLedgerError("reservation_not_found")
        if (!sameCodevalancheConversationTurnHandle(acceptInput.handle, reservation, identityHash)) {
          throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "handle")
        }
        if (reservation.terminal?.type === "accepted") {
          const turn = findCodevalancheConversationAcceptedTurn(state, reservation.original.reservationId)
          if (!sameCodevalancheConversationAcceptedPayload(turn, {
            runId,
            userMessage,
            assistantMessage,
            replayFacts,
            hashes,
            executed,
            providerOpaqueReference,
          })) {
            throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "terminal_payload")
          }
          return { state: "replayed", turn } as const
        }
        if (reservation.terminal) throw new CodevalancheConversationTurnLedgerError("reservation_not_active")
        if (state.acceptedTurns.some((turn) => turn.runId === runId)) {
          throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "runId")
        }
        if (!sameCodevalancheConversationTurnProcessOwner(reservation.owner, getCodevalancheConversationTurnProcessOwner())) {
          throw new CodevalancheConversationTurnLedgerError("reservation_busy", "owner")
        }
        const head = effectiveCodevalancheConversationTurnHead(state)
        const headParts = codevalancheConversationTurnHeadParts(head)
        if (
          head !== acceptInput.handle.baseWatermark ||
          headParts.revision !== acceptInput.handle.baseRevision ||
          headParts.digest !== acceptInput.handle.baseDigest
        ) throw new CodevalancheConversationTurnLedgerError("cas_conflict")
        const next = context.append(state, {
          type: "accepted",
          reservationId: reservation.original.reservationId,
          driverRunId: reservation.original.driverRunId,
          runId,
          turnKey: reservation.original.turnKey,
          baseRevision: reservation.original.baseRevision,
          baseDigest: reservation.original.baseDigest,
          parentWatermark: reservation.original.baseWatermark,
          userMessage,
          assistantMessage,
          replayFacts,
          hashes,
          executed,
          providerOpaqueReference,
        })
        return {
          state: "accepted",
          turn: findCodevalancheConversationAcceptedTurn(next, reservation.original.reservationId),
        } as const
      })
    },
    async abort(abortInput) {
      assertCodevalancheConversationTurnHandle(abortInput.handle, identityHash)
      return withLedgerLease(paths, identity, identityHash, async (context) => {
        const reservation = context.state.reservations.get(abortInput.handle.reservationId)
        if (!reservation) throw new CodevalancheConversationTurnLedgerError("reservation_not_found")
        if (!sameCodevalancheConversationTurnHandle(abortInput.handle, reservation, identityHash)) {
          throw new CodevalancheConversationTurnLedgerError("reservation_conflict", "handle")
        }
        if (reservation.terminal?.type === "aborted") return { state: "replayed" } as const
        if (reservation.terminal) throw new CodevalancheConversationTurnLedgerError("reservation_not_active", "accepted")
        if (!sameCodevalancheConversationTurnProcessOwner(reservation.owner, getCodevalancheConversationTurnProcessOwner())) {
          throw new CodevalancheConversationTurnLedgerError("reservation_busy", "owner")
        }
        context.append(context.state, {
          type: "aborted",
          reservationId: reservation.original.reservationId,
          driverRunId: reservation.original.driverRunId,
          turnKey: reservation.original.turnKey,
          reason: "caller",
        })
        return { state: "aborted" } as const
      })
    },
    readSnapshot,
    async queryDelta(queryInput) {
      const afterWatermark = queryInput?.afterWatermark ?? null
      if (afterWatermark !== null) parseCodevalancheConversationTurnWatermark(afterWatermark)
      const snapshot = await readSnapshot()
      let start = 0
      if (afterWatermark) {
        if (snapshot.branchAnchor?.sourceWatermark === afterWatermark) {
          start = 0
        } else {
          const index = snapshot.acceptedTurns.findIndex((turn) => turn.watermark === afterWatermark)
          if (index < 0) throw new CodevalancheConversationTurnLedgerError("watermark_not_ancestor")
          start = index + 1
        }
      }
      return {
        fromWatermark: afterWatermark,
        toWatermark: snapshot.headWatermark,
        turns: snapshot.acceptedTurns.slice(start),
      }
    },
  }
}

type LedgerMutationContext = {
  state: CodevalancheConversationTurnJournalState
  append(state: CodevalancheConversationTurnJournalState, event: CodevalancheConversationTurnNewRecord): CodevalancheConversationTurnJournalState
}

async function withLedgerLease<T>(
  paths: CodevalancheConversationTurnLedgerPaths,
  identity: CodevalancheConversationTurnIdentity,
  identityHash: string,
  callback: (context: LedgerMutationContext) => Promise<T>,
): Promise<T> {
  ensureCodevalancheConversationTurnLedgerFile(paths)
  const holder: CodevalancheConversationTurnLedgerLeaseHolder = { compromised: false }
  const release = await acquireCodevalancheConversationTurnLedgerLease({
    ledgerFile: paths.ledgerFile,
    identityHash,
    staleMs: OPERATION_LEASE_STALE_MS,
    holder,
  })
  if (!release) throw new CodevalancheConversationTurnLedgerError("ledger_busy")
  try {
    let state = loadJournal(paths, identity, identityHash)
    if (state.repairedTornTail) {
      replaceCodevalancheConversationTurnLedgerAtomically(paths.ledgerFile, state.stableBytes)
      state = { ...state, repairedTornTail: true }
    }
    const context: LedgerMutationContext = {
      state,
      append(current, event) {
        assertOperationLeaseOwned(holder)
        const built = buildCodevalancheConversationTurnRecord({
          state: current,
          identity,
          identityHash,
          event,
          at: new Date().toISOString(),
        })
        const bytes = Buffer.concat([current.stableBytes, built.line])
        try {
          replaceCodevalancheConversationTurnLedgerAtomically(paths.ledgerFile, bytes)
        } catch (error) {
          const reconciled = loadJournal(paths, identity, identityHash)
          if (reconciled.records.at(-1)?.digest === built.record.digest) return reconciled
          throw error
        }
        assertOperationLeaseOwned(holder)
        return applyCodevalancheConversationTurnRecord(current, built.record, built.line)
      },
    }
    const result = await callback(context)
    assertOperationLeaseOwned(holder)
    return result
  } finally {
    await release()
  }
}

function assertOperationLeaseOwned(holder: CodevalancheConversationTurnLedgerLeaseHolder): void {
  if (holder.compromised || !holder.isOwned?.()) {
    throw new CodevalancheConversationTurnLedgerError("lease_compromised")
  }
}

function loadJournal(
  paths: CodevalancheConversationTurnLedgerPaths,
  identity: CodevalancheConversationTurnIdentity,
  identityHash: string,
): CodevalancheConversationTurnJournalState {
  return parseCodevalancheConversationTurnJournal({
    bytes: readCodevalancheConversationTurnLedgerBytes(paths.ledgerFile),
    identity,
    identityHash,
  })
}

async function verifyBranchAnchor(
  rootDir: string,
  targetIdentity: CodevalancheConversationTurnIdentity,
  anchor: CodevalancheConversationTurnBranchAnchor,
): Promise<void> {
  if (sameIdentity(targetIdentity, anchor.sourceIdentity)) {
    throw new CodevalancheConversationTurnLedgerError("branch_anchor_conflict", "same_identity")
  }
  const source = createServerConversationTurnLedger({ rootDir, identity: anchor.sourceIdentity })
  const snapshot = await source.readSnapshot()
  if (!snapshot.acceptedTurns.some((turn) => turn.watermark === anchor.sourceWatermark)) {
    throw new CodevalancheConversationTurnLedgerError("branch_anchor_not_found")
  }
}

function normalizeBranchAnchor(anchor: CodevalancheConversationTurnBranchAnchor | null): CodevalancheConversationTurnBranchAnchor | null {
  if (!anchor) return null
  const sourceIdentity = assertCodevalancheConversationTurnIdentity(anchor.sourceIdentity)
  parseCodevalancheConversationTurnWatermark(anchor.sourceWatermark)
  return { sourceIdentity, sourceWatermark: anchor.sourceWatermark }
}

function sameIdentity(left: CodevalancheConversationTurnIdentity, right: CodevalancheConversationTurnIdentity): boolean {
  return left.tenantId === right.tenantId &&
    left.workspaceId === right.workspaceId &&
    left.conversationId === right.conversationId
}
