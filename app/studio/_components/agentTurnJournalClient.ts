import { isTurnChangeList, isTurnPath, type AgentTurnChange } from "../../../lib/contracts/workspace/agentTurnChanges.ts"
import { runCodevalancheStudioPayloadRead } from "../../../lib/ui/codevalancheStudioBackgroundReads.ts"
import { codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

export type AgentTurnJournal = {
  id: string
  status: "active" | "complete" | "undone" | "interrupted" | "unavailable"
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

function readTurn(value: unknown): AgentTurnJournal {
  if (!value || typeof value !== "object") throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  const turn = value as AgentTurnJournal
  if (typeof turn.id !== "string" || !["active", "complete", "undone", "interrupted", "unavailable"].includes(turn.status)
    || !Number.isSafeInteger(turn.createdAtMs) || !Number.isSafeInteger(turn.updatedAtMs) || !isTurnChangeList(turn.changes)
    || (turn.undoneSelection !== undefined && (turn.status !== "undone" || !Array.isArray(turn.undoneSelection)
      || !turn.undoneSelection.length || !turn.undoneSelection.every(isTurnPath)))
    || (turn.kept !== undefined && (!Array.isArray(turn.kept) || !turn.kept.every(isTurnPath)))) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  return turn
}

function endpoint(workspaceId: string) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-turns", workspaceId)
}

/** Why a turn that may have changed files has no Undo: its folder was not copied in time, no copy was begun, or its changes could not be recorded. */
type UndoUnavailable = "copy_late" | "copy_none" | "lost"
const isUndoUnavailable = (value: unknown): value is UndoUnavailable => value === "copy_late" || value === "copy_none" || value === "lost"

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

function readSummary(value: unknown, needsRestore: boolean): TurnSummary {
  const summary = value as Partial<TurnSummary> | null
  const counts = emptyCounts()
  if (!summary?.status || !["active", "complete", "undone", "interrupted", "unavailable"].includes(summary.status)
    || !summary.counts) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  let total = 0
  for (const kind of Object.keys(counts) as Array<keyof Counts>) {
    const n = summary.counts[kind]
    if (!Number.isSafeInteger(n) || n < 0) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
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

function sharedSummary(key: string, url: string, signal?: AbortSignal): Promise<TurnSummary | null> {
  signal?.throwIfAborted()
  const cached = settledTurns.get(key)
  if (cached) return Promise.resolve(cached)
  const active = flights.get(key)
  if (active) return watchRead(key, active, signal)
  const controller = new AbortController()
  const result = runCodevalancheStudioPayloadRead(async () => {
    const turn = await loadJournal(url, requestRouteWithin, controller.signal, true)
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
  if (view === "summary" && fetcher === requestRouteWithin) return sharedSummary(keyFor(workspaceId, runId), url, signal)
  return loadJournal(url, fetcher, signal, view === "summary")
}

async function loadJournal(url: string, fetcher: Fetch, signal: AbortSignal | undefined, summary: boolean) {
  const response = await fetcher(summary ? url + "&view=summary" : url, { signal, cache: "no-store" })
  // 503: the journal's host is not bound yet; 409: it is busy saving a large folder. Both pass (more slowly for a large
  // folder). Round 4 (1.1.69.8): "Turn history unavailable" showed on Creator after the install restart.
  if (response.status === 503 || response.status === 409) throw new AgentTurnJournalNotReady()
  if (!response.ok) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  const value = await response.json()
  if (value?.ok !== true) throw new CodevalancheStudioError("studio.turnJournal.unavailable")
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
export type UndoSelection = { revision: string; indices: number[] }

function validIndices(values: unknown, length: number): values is number[] {
  return Array.isArray(values) && values.every(n => Number.isSafeInteger(n) && n >= 0 && n < length)
    && new Set(values).size === values.length
}

function validRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value)
}

export type TestLocation = { name: string; path: string; line: number } & (
  | { kind: "moved"; fromPath: string; fromLine: number }
  | { kind: "focused" | "removed" | "disabled" }
)

function isTestLocation(item: TestLocation) {
  return item && isTurnPath(item.path) && Number.isSafeInteger(item.line) && item.line > 0
    && typeof item.name === "string" && item.name.length <= 300 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(item.name)
    && (item.kind === "moved" ? isTurnPath(item.fromPath) && Number.isSafeInteger(item.fromLine) && item.fromLine > 0
      : ["focused","removed","disabled"].includes(item.kind))
}

export type TurnProof = {
  current: boolean | null
  modifiedMs: number | null
  createdAtMs: number
  updatedAtMs: number
  removed: string[]
  disabled: string[]
  details?: TestLocation[]
  omitted?: number
}

export async function readTurnProof(workspaceId: string, conversationId: string, runId: string, signal: AbortSignal): Promise<TurnProof | null> {
  const query = new URLSearchParams({ runId, conversationId, view:"proof" })
  const response = await requestRouteWithin(endpoint(workspaceId) + "?" + query, { signal, cache:"no-store" })
  const value = await response.json()
  signal.throwIfAborted()
  const proof = value?.proof
  if (!response.ok || value?.ok !== true || value.runId !== runId || value.workspaceId !== workspaceId || !proof
    || (proof.current !== null && typeof proof.current !== "boolean")
    || !(proof.modifiedMs === null || Number.isSafeInteger(proof.modifiedMs))
    || !Number.isSafeInteger(proof.createdAtMs) || !Number.isSafeInteger(proof.updatedAtMs)
    || (proof.details !== undefined && (!Array.isArray(proof.details) || proof.details.length > 128 || !proof.details.every(isTestLocation)))
    || (proof.omitted !== undefined && (!Number.isSafeInteger(proof.omitted) || proof.omitted < 0))
    || !Array.isArray(proof.removed) || !proof.removed.every(isTurnPath)
    || !Array.isArray(proof.disabled) || !proof.disabled.every(isTurnPath)) return null
  return proof
}

export type TurnRecheck = { fixed: boolean; name: string }

/** 1.1.89.3: the engine repeats this turn's own tests on copies of its old and new code, once, and keeps the answer. */
export async function recheckTurn(workspaceId: string, runId: string, signal: AbortSignal): Promise<TurnRecheck | null> {
  const response = await requestRouteWithin(endpoint(workspaceId), { method: "POST", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId, action: "recheck" }) })
  const value = await response.json()
  const found = value?.recheck
  return response.ok && value?.ok === true && found && typeof found.fixed === "boolean"
    && typeof found.name === "string" && found.name ? found : null
}

export async function readUndoChoices(workspaceId: string, runId: string, signal: AbortSignal) {
  const url = endpoint(workspaceId) + "?runId=" + encodeURIComponent(runId) + "&view=selection"
  const response = await requestRouteWithin(url, { signal, cache: "no-store" })
  const value = await response.json()
  signal.throwIfAborted()
  const { revision, changes, selectable } = value?.selection ?? {}
  if (!response.ok || value?.ok !== true || !validRevision(revision)
    || !isTurnChangeList(changes) || !validIndices(selectable, changes.length)) {
    throw new CodevalancheStudioError("studio.turnJournal.unavailable")
  }
  return { revision, changes, selectable }
}

/** The copies the folder's first turn needs are made while its message is written; the engine decides whether any are. */
export function requestAgentTurnPreparation(workspaceId: string) {
  return requestRouteWithin(endpoint(workspaceId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "prepare" }) })
}

export async function changeAgentTurnJournal(workspaceId: string, runId: string, action: "undo" | "redo" | "restore" | UndoSelection, fetcher: Fetch = requestRouteWithin): Promise<
  { ok: true; turn: AgentTurnJournal; conflicts?: string[] } | { ok: false; conflicts: string[]; agentWorking?: boolean }
> {
  const key = keyFor(workspaceId, runId)
  invalidate(key)
  try {
    if (typeof action !== "string" && (!validRevision(action.revision) || !validIndices(action.indices, Number.MAX_SAFE_INTEGER) || !action.indices.length)) {
      throw new CodevalancheStudioError("studio.turnJournal.unavailable")
    }
    const body = typeof action === "string" ? { runId, action } : {
      runId, action: "undoSelected", revision: action.revision, indices: action.indices,
    }
    const response = await fetcher(endpoint(workspaceId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    const value = await response.json()
    const conflicts: string[] = Array.isArray(value?.conflicts) ? value.conflicts.filter(isTurnPath) : []
    // A finished Undo names what the person saved while it ran, and it left alone.
    if (response.ok && value?.ok === true) return { ok: true, turn: readTurn(value.turn), ...(conflicts.length ? { conflicts } : {}) }
    return { ok: false, conflicts: response.status === 409 ? conflicts : [],
      ...(response.status === 409 && value?.agentWorking === true ? { agentWorking: true } : {}) }
  } finally {
    invalidate(key)
  }
}
