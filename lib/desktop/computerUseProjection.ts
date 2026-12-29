import type { CodevalancheComputerUseObservation, CodevalancheComputerUseSession } from "./codevalancheDesktopComputerUseProtocol.ts"
import { projectComputerUseObservation, type ComputerUseObservationProjection } from "./computerUseObservationAdapter.ts"
import { COMPUTER_APPLIED_STATES, type ComputerAppliedState as ComputerUseUiState } from "../generated/contracts/computer-applied-state.ts"

export type ComputerUseAuthorityCursor = Readonly<{ authorityEpoch: number; seq: number }>
/** Read-only UI projection of the canonical W01 blob 755d30c2, never an admission or grant. */
export type ComputerUseAuthorityUiSnapshot = ComputerUseAuthorityCursor & Readonly<{
  /** Runtime instance whose epoch/seq these are; null when the source does not name one. */
  instanceId: string | null
  preferenceEnabled: boolean | null
  appliedState: ComputerUseUiState
  pendingAdmissions: number
  pendingApprovals: number
  inFlightEffects: number
  stopError: string | null
}>
type ComputerUseSnapshotInput = Readonly<{
  authority?: unknown
  activeSession: CodevalancheComputerUseSession | null
  latestObservation: CodevalancheComputerUseObservation | null
}>
type ComputerUseProjectionPort = Readonly<{
  readSnapshot(): ComputerUseSnapshotInput
  subscribeAuthority?(listener: (authority: ComputerUseAuthorityCursor) => void, afterSeq?: number): () => void
}>
type ComputerUseUiProjection = Readonly<{
  authority: ComputerUseAuthorityUiSnapshot | null
  session: CodevalancheComputerUseSession | null
  sessionId: string | null
  sessionTitle: string | null
  targetId: string | null
  sessionState: ComputerUseUiState
  observation: ComputerUseObservationProjection | null
  imageAvailability: "available" | "unavailable" | "none"
  stopWarning: string | null
  terminal: boolean
}>
/** `preview` with no live session: never `ok`, but it still carries the canonical authority. */
export const COMPUTER_USE_PREVIEW_NO_SESSION = "computer_use_pip_session_none"

export function readComputerUseAuthorityUiSnapshot(value: unknown): ComputerUseAuthorityUiSnapshot | null {
  if (!value || typeof value !== "object") return null
  const v = value as Record<string, unknown>
  if (!counter(v.authorityEpoch) || !counter(v.seq)
    || !nullableBoolean(v.preferenceEnabled)
    || !appliedState(v.appliedState)
    || !counter(v.pendingAdmissions) || !counter(v.pendingApprovals) || !counter(v.inFlightEffects)
    || !nullableString(v.stopError)
    || (v.instanceId != null && (typeof v.instanceId !== "string" || !v.instanceId))) return null
  return { instanceId: v.instanceId ?? null, authorityEpoch: v.authorityEpoch, seq: v.seq, preferenceEnabled: v.preferenceEnabled,
    appliedState: v.appliedState, pendingAdmissions: v.pendingAdmissions,
    pendingApprovals: v.pendingApprovals, inFlightEffects: v.inFlightEffects, stopError: v.stopError }
}

export function isComputerUseTerminalProjection(authority: ComputerUseAuthorityUiSnapshot | null, session: unknown): boolean {
  return authority !== null && authority.appliedState === "stopped" && session === null
    && authority.pendingAdmissions === 0 && authority.pendingApprovals === 0
    && authority.inFlightEffects === 0 && authority.stopError === null
}

export function projectComputerUseSnapshot(snapshot: ComputerUseSnapshotInput, nowMs = Date.now()): ComputerUseUiProjection {
  const authority = readComputerUseAuthorityUiSnapshot(snapshot.authority)
  const incompatible = snapshot.authority !== undefined && authority === null
  const session = snapshot.activeSession
  const targetId = session?.target?.id ?? null
  const observation = incompatible ? null : projectComputerUseObservation(snapshot.latestObservation, targetId, {
    includeScreenshot: true, includeAccessibility: false, nowMs,
  })
  const terminal = isComputerUseTerminalProjection(authority, session)
  return {
    authority,
    session,
    sessionId: session?.id ?? null,
    sessionTitle: session?.target?.title ?? null,
    targetId,
    sessionState: authority?.appliedState === "stopped" && !terminal ? "unknown" : authority?.appliedState ?? "unknown",
    observation,
    imageAvailability: incompatible ? "unavailable" : observation?.screenshot ? "available" : "none",
    stopWarning: authority?.stopError ?? null,
    terminal,
  }
}

/** Callback subscription and readSnapshot always belong to this exact source instance. */
export function createComputerUseProjectionStore(source: ComputerUseProjectionPort, options: Readonly<{ now?: () => number }> = {}) {
  const now = options.now ?? Date.now
  let current: ComputerUseUiProjection
  try { current = projectComputerUseSnapshot(source.readSnapshot(), now()) }
  catch { current = unavailableProjection() }
  let cursor = current.authority
  let disposed = false
  let notifying = false
  const queue: ComputerUseUiProjection[] = []
  const listeners = new Set<(value: ComputerUseUiProjection) => void>()
  const age = (value: ComputerUseUiProjection): ComputerUseUiProjection => value.observation
    ? { ...value, observation: { ...value.observation, ageMs: Math.max(0, now() - value.observation.capturedAtMs) } }
    : value
  const publish = (value: ComputerUseUiProjection) => {
    current = value
    queue.push(value)
    if (notifying) return
    notifying = true
    try {
      while (!disposed && queue.length) {
        const next = queue.shift()!
        for (const listener of [...listeners]) {
          if (disposed) break
          if (!listeners.has(listener)) continue
          try { listener(age(next)) } catch { /* One UI consumer cannot interrupt authority or other surfaces. */ }
        }
      }
    } finally { notifying = false }
  }
  const reconcile = (event?: ComputerUseAuthorityCursor) => {
    if (disposed) return
    if (event && (!validCursor(event) || (cursor && compareComputerUseCursor(event, cursor) <= 0))) return
    try {
      const next = projectComputerUseSnapshot(source.readSnapshot(), now())
      if (disposed) return
      if (!next.authority) { publish({ ...current, sessionState: "unknown", terminal: false, imageAvailability: "unavailable" }); return }
      if (cursor && compareComputerUseCursor(next.authority, cursor) <= 0) return
      // Never attach a new event cursor to an older observation read from the source.
      if (event && compareComputerUseCursor(next.authority, event) < 0) return
      cursor = next.authority
      publish(next)
    } catch {
      if (!disposed) publish({ ...current, sessionState: "unknown", terminal: false, imageAvailability: "unavailable" })
    }
  }
  let unsubscribe = () => {}
  try { unsubscribe = source.subscribeAuthority?.(event => reconcile(event), cursor?.seq ?? -1) ?? unsubscribe }
  catch { current = { ...current, sessionState: "unknown", terminal: false, imageAvailability: "unavailable" } }
  return {
    readSnapshot: () => age(current),
    subscribe(listener: (value: ComputerUseUiProjection) => void) {
      if (disposed) return () => {}
      listeners.add(listener)
      try { listener(age(current)) } catch { /* Isolate initial UI delivery too. */ }
      return () => { listeners.delete(listener) }
    },
    reconcile: () => reconcile(),
    dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
      queue.length = 0
      unsubscribe()
    },
  }
}

export function compareComputerUseCursor(left: ComputerUseAuthorityCursor, right: ComputerUseAuthorityCursor): number {
  return left.authorityEpoch === right.authorityEpoch ? left.seq - right.seq : left.authorityEpoch - right.authorityEpoch
}
function counter(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 }
function appliedState(value: unknown): value is ComputerUseUiState { return COMPUTER_APPLIED_STATES.some(state => state === value) }
function validCursor(value: ComputerUseAuthorityCursor): boolean { return counter(value.authorityEpoch) && counter(value.seq) }
function unavailableProjection(): ComputerUseUiProjection {
  return { authority: null, session: null, sessionId: null, sessionTitle: null, targetId: null, sessionState: "unknown",
    observation: null, imageAvailability: "unavailable", stopWarning: null, terminal: false }
}

function nullableBoolean(value: unknown): value is boolean | null { return value === null || typeof value === "boolean" }
function nullableString(value: unknown): value is string | null { return value === null || typeof value === "string" }
