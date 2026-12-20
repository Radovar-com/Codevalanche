import type { CodevalancheAgentEventStore } from "../agent/codevalancheAgentEventStore.ts"
import {
  advanceCodevalancheAgentEventLogValidationState, createCodevalancheAgentEventLogValidationState,
  validateCodevalancheAgentEventLog, validateNextCodevalancheAgentEvent, type CodevalancheAgentEventLogValidationState,
} from "../agent/codevalancheAgentEventLogValidation.ts"
import type { CodevalancheAgentEvent } from "../agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheRunLeaseGrant } from "../agent/codevalancheAgentRunLease.ts"
import type { ProjectScope } from "./codevalancheProjectsContracts.ts"
import { observeCodevalancheProjectsWorkspaceMode } from "./codevalancheProjectsWorkspaceMode.ts"
import {
  canonicalCodevalancheProjectsControlJson,
  codevalancheProjectsControlRequestHash,
  codevalancheProjectsControlStreamId,
  type ProjectControlRecord,
} from "./codevalancheProjectsControlValidation.ts"
import { CodevalancheProjectsError } from "./codevalancheProjectsErrors.ts"

export { codevalancheProjectsControlStreamId } from "./codevalancheProjectsControlValidation.ts"
export type { ProjectControlRecord } from "./codevalancheProjectsControlValidation.ts"

export type ProjectControlReceipt = Readonly<{
  streamId: string
  eventId: string
  seq: number
  revision: number
  controllerTerm: number
  operationId: string
  requestHash: string
}>
export type ProjectControlAppend = Readonly<{
  operationId: string
  expectedRevision: number
  expectedControllerTerm: number
  controllerTerm?: number
  data: Record<string, unknown>
  leaseGrant?: CodevalancheRunLeaseGrant
}>

/**
 * Server-only control history on the profile's existing, context-attested store.
 * Scope must come from the caller's authority, never model-authored arguments.
 * A receipt leaves this module only after append commits or committed readback
 * proves the identical operation already committed. Data stays internal.
 */
export function createCodevalancheProjectsControlJournal(input: {
  store: CodevalancheAgentEventStore
  scope: ProjectScope
  now?: () => string
}) {
  const scope = Object.freeze({ ...input.scope })
  const streamId = codevalancheProjectsControlStreamId(scope)
  function events(): CodevalancheAgentEvent[] {
    const cached = verifiedImmutable()
    if (cached) return [...cached.events]
    const found = input.store.list(streamId)
    if (found.length) {
      const validation = validateCodevalancheAgentEventLog(found)
      if (!validation.ok) throw new CodevalancheProjectsError("project_control_invalid_history", `project_control_invalid_history:${validation.errors.join(",")}`)
      if (found.some((event) => event.runId !== streamId)) throw new CodevalancheProjectsError("project_control_scope_mismatch")
    }
    return found
  }
  /**
   * P12: the frozen committed stream, validated once per record. The key is the
   * exact record objects one `listImmutable(streamId)` call returned, so a
   * concurrent append is either wholly in that snapshot or not at all; another
   * stream's append never touches this entry. Anything not frozen keeps the
   * original clone + whole-stream validation path.
   */
  function verifiedImmutable(): ControlStreamCache | null {
    const found = input.store.listImmutable?.(streamId)
    if (!found) return null
    const streams = controlStreamCaches.get(input.store) ?? new Map<string, ControlStreamCache>()
    controlStreamCaches.set(input.store, streams)
    const previous = streams.get(streamId)
    const reusable = previous && previous.events.length <= found.length
      && previous.events.every((event, index) => event === found[index]) ? previous : undefined
    if (reusable && reusable.events.length === found.length) return reusable
    const added = found.slice(reusable?.events.length ?? 0)
    if (!added.every(frozenEvent)) { streams.delete(streamId); return null }
    if (added.some((event) => event.runId !== streamId)) { streams.delete(streamId); throw new CodevalancheProjectsError("project_control_scope_mismatch") }
    // Steps never move the cached fold on a refusal, but the cache entry is
    // replaced (not edited) so a concurrent reader of `previous` is unaffected.
    const validation = reusable ? reusable.validation : createCodevalancheAgentEventLogValidationState()
    if (reusable) streams.delete(streamId)
    for (const event of added) {
      const verdict = validateNextCodevalancheAgentEvent(validation, event)
      if (!verdict.ok) throw new CodevalancheProjectsError("project_control_invalid_history", `project_control_invalid_history:${verdict.errors.join(",")}`)
      advanceCodevalancheAgentEventLogValidationState(validation, event)
    }
    const next: ControlStreamCache = { events: Object.freeze([...found]), validation,
      records: Object.freeze(found.map((event) => event.payload as ProjectControlRecord)), replays: reusable?.replays ?? new Map() }
    streams.set(streamId, next)
    return next
  }
  function read(): readonly ProjectControlRecord[] {
    const cached = verifiedImmutable()
    const records = cached ? cached.records : events().map((event) => event.payload as ProjectControlRecord)
    for (const record of records) observeCodevalancheProjectsWorkspaceMode(record)
    return cached ? [...records] : records
  }
  function append(request: ProjectControlAppend): ProjectControlReceipt {
    const controllerTerm = request.controllerTerm ?? (request.expectedControllerTerm || 1)
    // Hash the original request, before the store's secret masker. This is an
    // opaque request identity: replay must not hash the redacted stored body.
    const body = JSON.parse(canonicalCodevalancheProjectsControlJson({
      data: request.data, controllerTerm,
      ...(request.leaseGrant === undefined ? {} : { leaseGrant: request.leaseGrant }),
    })) as { data: Record<string, unknown>; leaseGrant?: CodevalancheRunLeaseGrant }
    // A lease grant authorizes this attempt; it is not the semantic request.
    // A committed takeover may be retried without that now-consumed grant.
    const requestHash = codevalancheProjectsControlRequestHash({ data: body.data, controllerTerm })
    for (let attempt = 0; ; attempt += 1) {
      const previous = events()
      const duplicate = previous.find((event) => (event.payload as ProjectControlRecord).operationId === request.operationId)
      if (duplicate) {
        if ((duplicate.payload as ProjectControlRecord).requestHash !== requestHash) throw new CodevalancheProjectsError("project_control_idempotency_conflict")
        return receipt(duplicate)
      }
      const tail = previous.at(-1)?.payload as ProjectControlRecord | undefined
      if (request.expectedRevision !== (tail?.revision ?? 0)) throw new CodevalancheProjectsError("project_control_stale_revision")
      if (request.expectedControllerTerm !== (tail?.controllerTerm ?? 0)) throw new CodevalancheProjectsError("project_control_stale_term")
      const record: ProjectControlRecord = {
        scope, expectedRevision: request.expectedRevision, revision: request.expectedRevision + 1,
        expectedControllerTerm: request.expectedControllerTerm, controllerTerm,
        operationId: request.operationId, requestHash, data: body.data,
        ...(body.leaseGrant === undefined ? {} : { leaseGrant: body.leaseGrant }),
      }
      const event: CodevalancheAgentEvent = {
        v: 1, runId: streamId, seq: previous.length + 1, ts: input.now?.() ?? new Date().toISOString(),
        kind: previous.length ? "project.transition" : "project.created", payloadV: 1, payload: record,
      }
      try {
        input.store.append(event)
        observeCodevalancheProjectsWorkspaceMode(record)
        return receipt(event)
      } catch (error) {
        // Another process may commit between our read and the store's lock.
        // Only that known sequence race permits readback/retry. The original
        // CAS remains unchanged: a different winner makes it stale, not success.
        if (attempt >= 2 || !(error instanceof Error)
          || !error.message.startsWith("invalid_codevalanche_agent_event_log:non_contiguous_seq:")) throw error
      }
    }
  }
  return {
    streamId, read, append,
    prepareLeaseTakeover(): CodevalancheRunLeaseGrant {
      if (!input.store.prepareProjectControlLeaseTakeover) throw new CodevalancheProjectsError("project_control_takeover_not_supported")
      return input.store.prepareProjectControlLeaseTakeover(streamId)
    },
    /**
     * P12: on frozen records the reduced state is cached per (stream, reducer,
     * initial value) and keyed by the exact committed records it folded; a
     * longer snapshot of the same prefix folds only the new records. The cached
     * fold is frozen; each caller still gets its own copy of the CURRENT state
     * (callers edit snapshots), which costs one state clone instead of a deep
     * clone + validation + reduction of the whole history.
     */
    replay<T>(initial: T, reduce: (state: T, record: ProjectControlRecord) => T): T {
      const records = read()
      const cached = controlStreamCaches.get(input.store)?.get(streamId)
      if (!cached || cached.records.length !== records.length || !cached.records.every((record, index) => record === records[index])) {
        return records.reduce(reduce, initial)
      }
      let initialKey: string
      try { initialKey = canonicalCodevalancheProjectsControlJson(initial) } catch { return records.reduce(reduce, initial) }
      const byReducer = cached.replays.get(reduce) ?? new Map<string, { count: number; state: unknown }>()
      cached.replays.set(reduce, byReducer)
      const previous = byReducer.get(initialKey)
      const from = previous && previous.count <= records.length ? previous.count : 0
      let state = from ? previous!.state as T : initial
      for (let index = from; index < records.length; index += 1) state = reduce(state, records[index]!)
      if (from !== records.length) byReducer.set(initialKey, { count: records.length, state: freezeReplayState(state) })
      return structuredClone(state)
    },
  }
}

type ControlStreamCache = {
  readonly events: readonly CodevalancheAgentEvent[]
  readonly validation: CodevalancheAgentEventLogValidationState
  readonly records: readonly ProjectControlRecord[]
  readonly replays: Map<(...args: never[]) => unknown, Map<string, { count: number; state: unknown }>>
}
/** Per store, per control stream; an append to another stream never invalidates an entry. */
const controlStreamCaches = new WeakMap<object, Map<string, ControlStreamCache>>()
const frozenEvent = (event: CodevalancheAgentEvent) => Object.isFrozen(event) && Object.isFrozen(event.payload)
/** Freezes only what the reducer created; committed records are already deeply frozen. */
function freezeReplayState<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) freezeReplayState(child)
  return value
}

function receipt(event: CodevalancheAgentEvent): ProjectControlReceipt {
  const record = event.payload as ProjectControlRecord
  return {
    streamId: event.runId, eventId: `${event.runId}:${event.seq}`, seq: event.seq,
    revision: record.revision, controllerTerm: record.controllerTerm,
    operationId: record.operationId, requestHash: record.requestHash,
  }
}
