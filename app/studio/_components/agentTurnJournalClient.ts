import { journalChange, journalConflict, prepareJournal, readRecheck, recheckJournal, validRevision, type JournalChange, type TurnRecheck, type UndoSelection } from "../../../lib/generated/contracts/workspace-routes/turn-changes.ts"
import { isTurnChangeList, isTurnPath, type AgentTurnChange } from "../../../lib/contracts/workspace/agentTurnChanges.ts"
import { runCodevalancheStudioPayloadRead } from "../../../lib/ui/codevalancheStudioBackgroundReads.ts"
import { codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { isTurnProof, type TurnProof } from "../../../lib/generated/contracts/workspace-routes/turn-proof.ts"
import { turnStatuses } from "../../../lib/generated/contracts/workspace-routes/turn-journal.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

export type AgentTurnJournal = {
  id: string
  status: typeof turnStatuses[number]
  createdAtMs: number
  updatedAtMs: number
  changes: AgentTurnChange[]
  undoneSelection?: string[]
  /** The turn stopped before it finished (its owner is gone): its files are restored only on request. */
  needsRestore?: boolean
  /** The app stopped during the turn, and nothing shows that these files were still as the turn left them. */
  kept?: string[]
}
type Fetch = (input: string, init?: RequestInit) => Promise<Response>

type JournalTarget = { workspaceId: string; runId: string }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
const optionalFlag = (value: unknown) => value === undefined || typeof value === "boolean"
const isStatus = (value: unknown): value is AgentTurnJournal["status"] =>
  turnStatuses.some(status => status === value)

function confirmed(response: Response, body: unknown, target: JournalTarget): body is Record<string, unknown> {
  return response.ok && (response.status === undefined || response.status === 200) && record(body) && body.ok === true
    && (body.workspaceId === undefined || body.workspaceId === target.workspaceId)
    && (body.runId === undefined || body.runId === target.runId)
    && body.error == null && body[journalConflict.paths] === undefined && optionalFlag(body[journalConflict.working]) && body[journalConflict.working] !== true
}

function readTurn(turn: unknown): AgentTurnJournal {
  if (!record(turn) || typeof turn.id !== "string" || !isStatus(turn.status)
    || !integer(turn.createdAtMs) || !integer(turn.updatedAtMs) || !isTurnChangeList(turn.changes)
    || !optionalFlag(turn.needsRestore)
    || (turn.undoneSelection !== undefined && (turn.status !== "undone" || !Array.isArray(turn.undoneSelection)
      || !turn.undoneSelection.length || !turn.undoneSelection.every(isTurnPath)))
    || (turn.kept !== undefined && (!Array.isArray(turn.kept) || !turn.kept.every(isTurnPath)))) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  if (turn.undoneSelection !== undefined) {
    const paths = new Set(turn.changes.map(change => change.path))
    if (!turn.undoneSelection.every(path => paths.delete(path))) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  }
  // Project only turn fields. An unrelated counts property must not skip the local summary.
  return { id: turn.id, status: turn.status, createdAtMs: turn.createdAtMs, updatedAtMs: turn.updatedAtMs,
    changes: turn.changes, ...(turn.undoneSelection ? { undoneSelection: turn.undoneSelection } : {}),
    ...(typeof turn.needsRestore === "boolean" ? { needsRestore: turn.needsRestore } : {}),
    ...(turn.kept ? { kept: turn.kept } : {}) }
}

function endpoint(workspaceId: string) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-turns", workspaceId)
}

/** Why a turn that may have changed files has no Undo: its folder was not copied in time, no copy was begun, or its changes could not be recorded.
 * `copy_pending`: the first copy of a large folder goes on beside the project. `copy_waiting`: it still does, and an earlier turn already said so. */
const UNDO_UNAVAILABLE = ["copy_late", "copy_none", "copy_pending", "copy_waiting", "lost"] as const
type UndoUnavailable = typeof UNDO_UNAVAILABLE[number]
const isUndoUnavailable = (value: unknown): value is UndoUnavailable => UNDO_UNAVAILABLE.some(reason => reason === value)

/** Files an Undo left as they are: the first ones by name, and how many there are. */
type KeptFiles = { files: string[]; total: number }
const KEPT_SHOWN = 20

type Counts = Record<AgentTurnChange["kind"], number>
export type TurnSummary = Pick<AgentTurnJournal, "status" | "needsRestore"> & { counts: Counts; total: number; canSelect?: boolean; partial?: boolean; undoBlockedByOverlap?: boolean; commandsWithoutUndo?: boolean; undoUnavailable?: UndoUnavailable; tests?: boolean; kept?: KeptFiles }

function emptyCounts(): Counts {
  return { created: 0, modified: 0, deleted: 0, renamed: 0 }
}

export function summarizeTurn(turn: AgentTurnJournal | TurnSummary): TurnSummary {
  if ("counts" in turn) return turn
  const counts = emptyCounts()
  const chosen = turn.undoneSelection && new Set(turn.undoneSelection)
  let total = 0
  for (const change of turn.changes) {
    if (chosen && !chosen.has(change.path)) continue
    counts[change.kind]++
    total++
  }
  if (chosen && (total !== chosen.size || !total)) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  return { status: turn.status, needsRestore: turn.needsRestore, counts, total, ...(chosen ? { partial: true } : {}),
    ...(turn.kept?.length ? { kept: { files: turn.kept.slice(0, KEPT_SHOWN), total: turn.kept.length } } : {}) }
}

function readKept(value: unknown): { kept?: KeptFiles } {
  const kept = value as Partial<KeptFiles> | null | undefined
  if (!kept?.total) return {}
  if (!Array.isArray(kept.files) || !kept.files.every(isTurnPath) || !Number.isSafeInteger(kept.total) || kept.total < kept.files.length) {
    throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  }
  return { kept: { files: kept.files, total: kept.total } }
}

function readSummary(summary: unknown, needsRestore: boolean): TurnSummary {
  const counts = emptyCounts()
  if (!record(summary) || !isStatus(summary.status) || !record(summary.counts)
    || ![summary.canSelect, summary.partial, summary.tests].every(optionalFlag)) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  let total = 0
  for (const kind of Object.keys(counts) as Array<keyof Counts>) {
    const n = summary.counts[kind]
    if (!integer(n) || n < 0) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
    counts[kind] = n
    total += n
  }
  if (!Number.isSafeInteger(total)) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  return { status: summary.status, counts, total, needsRestore,
    ...(summary.canSelect === true ? { canSelect: true } : {}),
    ...(summary.tests === true ? { tests: true } : {}),
    ...(summary.partial === true && summary.status === "undone" ? { partial: true } : {}),
    ...readKept(summary.kept) }
}

/** Only four counters per settled row. Keep file lists out of both React state and the cache;
 * a turn the app stopped in names at most the first files it left as they are. */
const settledTurns = new Map<string, TurnSummary>()
const SETTLED_TURNS_HELD = 400
type Flight = { controller: AbortController; result: Promise<TurnSummary | null>; readers: number }
const flights = new Map<string, Flight>()
const keyFor = (workspaceId: string, runId: string) => JSON.stringify([workspaceId, runId])

function invalidate(key: string) {
  settledTurns.delete(key)
  const flight = flights.get(key)
  flights.delete(key)
  flight?.controller.abort()
}

/** Requests share the application's bulk-read slots through body parsing.
 * Releasing one mounted row does not abandon the other row's read. */
function watchRead(key: string, flight: Flight, signal?: AbortSignal): Promise<TurnSummary | null> {
  flight.readers++
  return new Promise<TurnSummary | null>((resolve, reject) => {
    const cancel = () => reject(signal?.reason)
    signal?.addEventListener("abort", cancel, { once: true })
    flight.result.then(resolve, reject).finally(() => signal?.removeEventListener("abort", cancel))
  }).finally(() => {
    if (--flight.readers === 0 && flights.get(key) === flight) invalidate(key)
  })
}

function sharedSummary(key: string, url: string, target: JournalTarget, signal?: AbortSignal): Promise<TurnSummary | null> {
  signal?.throwIfAborted()
  const cached = settledTurns.get(key)
  if (cached) return Promise.resolve(cached)
  const active = flights.get(key)
  if (active) return watchRead(key, active, signal)
  const controller = new AbortController()
  const result = runCodevalancheStudioPayloadRead(async () => {
    const turn = await loadJournal(url, requestRouteWithin, controller.signal, true, target)
    controller.signal.throwIfAborted()
    const summary = turn && summarizeTurn(turn)
    if (summary?.status === "complete" && !summary.needsRestore) {
      settledTurns.set(key, summary)
      if (settledTurns.size > SETTLED_TURNS_HELD) settledTurns.delete(settledTurns.keys().next().value!)
    }
    return summary
  }, controller.signal).finally(() => {
    if (flights.get(key)?.controller === controller) flights.delete(key)
  })
  const flight = { controller, result, readers: 0 }
  flights.set(key, flight)
  return watchRead(key, flight, signal)
}

/** The journal cannot be read yet, not that it is broken: asked again quietly for a while. */
export class AgentTurnJournalNotReady extends Error {
  constructor() { super("studio.turnJournal.unavailable") }
}

export async function readAgentTurnJournal(workspaceId: string, runId: string, fetcher: Fetch = requestRouteWithin, signal?: AbortSignal, view?: "summary"): Promise<AgentTurnJournal | TurnSummary | null> {
  const url = `${endpoint(workspaceId)}?runId=${encodeURIComponent(runId)}`
  if (view === "summary" && fetcher === requestRouteWithin) return sharedSummary(keyFor(workspaceId, runId), url, { workspaceId, runId }, signal)
  return loadJournal(url, fetcher, signal, view === "summary", { workspaceId, runId })
}

async function loadJournal(url: string, fetcher: Fetch, signal: AbortSignal | undefined, summary: boolean, target: JournalTarget) {
  const response = await fetcher(summary ? url + "&view=summary" : url, { signal, cache: "no-store" })
  // 503: the journal's host is not bound yet; 409: it is busy saving a large folder. Both pass (more slowly for a large
  // folder). Round 4 (1.1.69.8): "Turn history unavailable" showed on Creator after the install restart.
  if (response.status === 503 || response.status === 409) throw new AgentTurnJournalNotReady()
  if (!response.ok) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  const value: unknown = await response.json()
  if (!confirmed(response, value, target) || !optionalFlag(value.needsRestore)
    || !optionalFlag(value.undoBlockedByOverlap) || !optionalFlag(value.commandsWithoutUndo)) {
    throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  }
  if (summary && "summary" in value) {
    const result = value.summary === null ? null : readSummary(value.summary, value.needsRestore === true)
    // The second writer has no manifest. Absence or zero counts alone never imply overlap.
    if (value.undoBlockedByOverlap === true && value.needsRestore === false) {
      if (!result) return { status: "unavailable" as const, counts: emptyCounts(), total: 0, undoBlockedByOverlap: true }
      if (!result.total && (result.status === "active" || result.status === "complete")) return { ...result, undoBlockedByOverlap: true }
    }
    // No snapshot of this turn, and it may have changed files. Older turns say it for their commands alone.
    const undoUnavailable = isUndoUnavailable(value.undoUnavailable) ? value.undoUnavailable : undefined
    if ((undoUnavailable || value.commandsWithoutUndo === true) && value.needsRestore === false && (!result || result.status === "unavailable")) {
      return { ...(result ?? { status: "unavailable" as const, counts: emptyCounts(), total: 0 }),
        ...(undoUnavailable ? { undoUnavailable } : { commandsWithoutUndo: true }) }
    }
    return result
  }
  // Older engines return a full turn. Validate it before reducing it.
  if (value.turn === null) return null
  const parsed = readTurn(value.turn)
  const turn = value.needsRestore === true ? { ...parsed, needsRestore: true } : parsed
  return summary ? summarizeTurn(turn) : turn
}

export type UndoChoices = Awaited<ReturnType<typeof readUndoChoices>>
export type { UndoSelection }

function validIndices(values: unknown, length: number): values is number[] {
  return Array.isArray(values) && values.every(n => Number.isSafeInteger(n) && n >= 0 && n < length)
    && new Set(values).size === values.length
}

export type { TurnProof } from "../../../lib/generated/contracts/workspace-routes/turn-proof.ts"

export async function readTurnProof(workspaceId: string, conversationId: string, runId: string, signal: AbortSignal): Promise<TurnProof | null> {
  const query = new URLSearchParams({ runId, conversationId, view:"proof" })
  const response = await requestRouteWithin(endpoint(workspaceId) + "?" + query, { signal, cache:"no-store" })
  const value: unknown = await response.json()
  signal.throwIfAborted()
  if (!confirmed(response, value, { workspaceId, runId }) || value.runId !== runId || value.workspaceId !== workspaceId) return null
  if (value.code != null || value.errorCode != null || value.errorInfo != null) return null
  return isTurnProof(value.proof) ? value.proof : null
}

export type { TurnRecheck }

/** 1.1.89.3: the engine repeats this turn's own tests on copies of its old and new code, once, and keeps the answer. */
export async function recheckTurn(workspaceId: string, runId: string, signal: AbortSignal): Promise<TurnRecheck | null> {
  const init = recheckJournal(runId)
  if (!init) return null
  const response = await requestRouteWithin(endpoint(workspaceId), { ...init, signal })
  const value: unknown = await response.json()
  return confirmed(response, value, { workspaceId, runId }) ? readRecheck(value) : null
}

export async function readUndoChoices(workspaceId: string, runId: string, signal: AbortSignal) {
  const url = endpoint(workspaceId) + "?runId=" + encodeURIComponent(runId) + "&view=selection"
  const response = await requestRouteWithin(url, { signal, cache: "no-store" })
  const value: unknown = await response.json()
  signal.throwIfAborted()
  if (!confirmed(response, value, { workspaceId, runId }) || !record(value.selection)) {
    throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  }
  const { revision, changes, selectable } = value.selection
  if (!validRevision(revision)
    || !isTurnChangeList(changes) || !validIndices(selectable, changes.length)) {
    throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  }
  return { revision, changes, selectable }
}

/** The copies the folder's first turn needs are made while its message is written; the engine decides whether any are. */
export function requestAgentTurnPreparation(workspaceId: string) {
  return requestRouteWithin(endpoint(workspaceId), prepareJournal())
}

export async function changeAgentTurnJournal(workspaceId: string, runId: string, action: JournalChange | UndoSelection, fetcher: Fetch = requestRouteWithin): Promise<
  { ok: true; turn: AgentTurnJournal; conflicts?: string[] } | { ok: false; conflicts: string[]; agentWorking?: boolean }
> {
  const key = keyFor(workspaceId, runId)
  invalidate(key)
  try {
    if (typeof action !== "string" && (!validRevision(action.revision) || !validIndices(action.indices, Number.MAX_SAFE_INTEGER) || !action.indices.length)) {
      throw new CodevalancheStudioError("studio.turnJournal.unavailable")
    }
    const init = journalChange(runId, action)
    if (!init) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
    const response = await fetcher(endpoint(workspaceId), init)
    const value: unknown = await response.json()
    // A finished Undo names what the person saved while it ran, and it left alone.
    const { conflicts: left, ...receipt } = record(value) ? value : {}
    if (confirmed(response, receipt, { workspaceId, runId })) {
      if (left !== undefined && (!Array.isArray(left) || !left.every(isTurnPath))) return { ok: false, conflicts: [] }
      const turn = readTurn(receipt.turn)
      // A retry can finish an interrupted restore, even when the new action was Undo.
      if (turn.status === "active" || turn.status === "unavailable") return { ok: false, conflicts: [] }
      return { ok: true, turn, ...(left?.length ? { conflicts: left } : {}) }
    }
    if (response.status !== journalConflict.status || !record(value) || (value.ok !== undefined && value.ok !== false)
      || (value.runId !== undefined && value.runId !== runId)
      || (value.workspaceId !== undefined && value.workspaceId !== workspaceId)) {
      return { ok: false, conflicts: [] }
    }
    const working = value[journalConflict.working], paths = value[journalConflict.paths]
    if (!optionalFlag(working) || (working && paths !== undefined)) return { ok: false, conflicts: [] }
    return { ok: false, conflicts: Array.isArray(paths) ? paths.filter(isTurnPath) : [],
      ...(working ? { agentWorking: true } : {}) }
  } finally {
    invalidate(key)
  }
}
