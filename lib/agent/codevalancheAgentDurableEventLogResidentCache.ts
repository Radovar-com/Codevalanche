import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import {
  readCodevalancheAgentDurableEventLogIndexedEvents,
  type CodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogIndex.ts"

/**
 * A byte budget for the journal events a process keeps in memory.
 *
 * BEFORE: the append cache held every event of the journal, forever, as frozen
 * objects -- 575 MB resident on the reference profile, for a process whose UI
 * shows at most a handful of runs. There was no ceiling and no eviction; the
 * only way back was `invalidate`, which dropped everything or nothing.
 *
 * NOW: the index is resident (single-digit megabytes, and it is what makes any
 * of this possible) and the EVENTS of a run are resident only while they are
 * being used, under a stated ceiling. When the ceiling is reached the
 * least-recently-used run's events are dropped from memory.
 *
 * WHAT EVICTION MAY NEVER DO, and does not:
 *
 *  - It never touches the journal. Eviction drops a JS array; `events.jsonl`,
 *    `events.audit.jsonl`, the head and the anchor are not opened, and the next
 *    reader re-reads the same verified bytes from the same positions.
 *  - It never interrupts an active run. A run the store is appending to is
 *    PINNED for the duration, and a pinned run is not an eviction candidate --
 *    not even when the budget is exceeded. Exceeding the budget is reported
 *    (`overBudget`), never resolved by evicting something that is in use.
 *
 * The counters are here because a budget without hit/miss/eviction numbers is
 * a guess: they are what says whether the ceiling is helping or thrashing.
 */

export type CodevalancheAgentDurableEventLogResidentCounters = {
  hits: number
  misses: number
  evictions: number
  evictedBytes: number
  /** Times the budget could not be met because every candidate was pinned. */
  overBudget: number
}

export type CodevalancheAgentDurableEventLogResidentCache = {
  maxBytes: number
  residentBytes: number
  counters: CodevalancheAgentDurableEventLogResidentCounters
  entries: Map<string, CodevalancheAgentDurableEventLogResidentEntry>
  pinned: Set<string>
  clock: number
}

export type CodevalancheAgentDurableEventLogResidentEntry = {
  runId: string
  events: CodevalancheAgentEvent[]
  bytes: number
  lastUsed: number
}

/**
 * 128 MiB, which is the figure `budgets.json` proposed for this cache in Lot 0
 * and which nothing had yet been able to honour, because nothing was counting
 * bytes. It is a PROPOSAL turned into an enforced ceiling, not a measured
 * optimum; the counters are what a later pass would tune it against.
 */
export const CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_RESIDENT_BUDGET_BYTES = 128 * 1024 * 1024

export function createCodevalancheAgentDurableEventLogResidentCache(
  maxBytes = CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_RESIDENT_BUDGET_BYTES,
): CodevalancheAgentDurableEventLogResidentCache {
  return {
    maxBytes,
    residentBytes: 0,
    counters: { hits: 0, misses: 0, evictions: 0, evictedBytes: 0, overBudget: 0 },
    entries: new Map(),
    pinned: new Set(),
    clock: 0,
  }
}

/**
 * One run's events, from memory when they are there and from the indexed
 * positions when they are not.
 *
 * The records are frozen at ingestion, so a reader cannot tell a hit from a
 * miss except in cost -- which is the whole point of being allowed to drop
 * them.
 */
export function readCodevalancheAgentDurableEventLogResidentRunEvents(input: {
  cache: CodevalancheAgentDurableEventLogResidentCache
  index: CodevalancheAgentDurableEventLogIndex
  runId: string
}): CodevalancheAgentEvent[] {
  const cache = input.cache
  const existing = cache.entries.get(input.runId)
  if (existing) {
    cache.counters.hits += 1
    cache.clock += 1
    existing.lastUsed = cache.clock
    // Checked on a HIT as well, not only on admission: the ceiling can be
    // lowered while runs are already resident, and a budget that was only
    // enforced when something new arrived would never act on that. The entry
    // just touched is the most recently used, so it is the last thing eviction
    // would reach, and the array the caller is about to get is already held.
    enforceCodevalancheAgentDurableEventLogResidentBudget(cache)
    return existing.events
  }
  cache.counters.misses += 1
  const read = readCodevalancheAgentDurableEventLogIndexedEvents({ index: input.index, runId: input.runId })
  const events = read.events.map(freezeCodevalancheAgentDurableEventValue)
  admitCodevalancheAgentDurableEventLogResidentRun({ cache, runId: input.runId, events })
  return events
}

export function admitCodevalancheAgentDurableEventLogResidentRun(input: {
  cache: CodevalancheAgentDurableEventLogResidentCache
  runId: string
  events: CodevalancheAgentEvent[]
}): void {
  const cache = input.cache
  const previous = cache.entries.get(input.runId)
  if (previous) cache.residentBytes -= previous.bytes
  const bytes = estimateCodevalancheAgentDurableEventLogRunBytes(input.events)
  cache.clock += 1
  cache.entries.set(input.runId, { runId: input.runId, events: input.events, bytes, lastUsed: cache.clock })
  cache.residentBytes += bytes
  enforceCodevalancheAgentDurableEventLogResidentBudget(cache)
}

/**
 * Appends one event to a run that is already resident.
 *
 * Called from the append path, which has the event in hand and has just
 * committed it. A run that is NOT resident is left alone: the next reader will
 * pick the whole run up from its indexed positions, including this event.
 */
export function recordCodevalancheAgentDurableEventLogResidentAppend(input: {
  cache: CodevalancheAgentDurableEventLogResidentCache
  runId: string
  event: CodevalancheAgentEvent
}): void {
  const entry = input.cache.entries.get(input.runId)
  if (!entry) return
  const frozen = freezeCodevalancheAgentDurableEventValue(input.event)
  entry.events.push(frozen)
  const added = estimateCodevalancheAgentDurableEventBytes(frozen)
  entry.bytes += added
  input.cache.residentBytes += added
  input.cache.clock += 1
  entry.lastUsed = input.cache.clock
  enforceCodevalancheAgentDurableEventLogResidentBudget(input.cache)
}

export function pinCodevalancheAgentDurableEventLogResidentRun(
  cache: CodevalancheAgentDurableEventLogResidentCache,
  runId: string,
): void {
  cache.pinned.add(runId)
}

export function unpinCodevalancheAgentDurableEventLogResidentRun(
  cache: CodevalancheAgentDurableEventLogResidentCache,
  runId: string,
): void {
  cache.pinned.delete(runId)
  enforceCodevalancheAgentDurableEventLogResidentBudget(cache)
}

export function clearCodevalancheAgentDurableEventLogResidentCache(
  cache: CodevalancheAgentDurableEventLogResidentCache,
): void {
  cache.entries.clear()
  cache.residentBytes = 0
}

export function enforceCodevalancheAgentDurableEventLogResidentBudget(
  cache: CodevalancheAgentDurableEventLogResidentCache,
): void {
  if (cache.residentBytes <= cache.maxBytes) return
  const candidates = [...cache.entries.values()]
    .filter((entry) => !cache.pinned.has(entry.runId))
    .sort((left, right) => left.lastUsed - right.lastUsed)
  for (const entry of candidates) {
    if (cache.residentBytes <= cache.maxBytes) return
    cache.entries.delete(entry.runId)
    cache.residentBytes -= entry.bytes
    cache.counters.evictions += 1
    cache.counters.evictedBytes += entry.bytes
  }
  // Every remaining holder is pinned, which means it is in use. The budget is
  // reported as exceeded rather than met by dropping a run mid-flight: a
  // memory ceiling is not allowed to become silent output loss.
  if (cache.residentBytes > cache.maxBytes) cache.counters.overBudget += 1
}

/**
 * The size of a run's events as the budget counts them.
 *
 * Deliberately the JSON byte length rather than a heap measurement: it is what
 * the journal itself charges for those events, it is stable across V8
 * versions, and it can be computed on the append path without a heap snapshot.
 * It undercounts object overhead, so the real resident figure is somewhat
 * higher than the budget -- stated here rather than hidden, and the same
 * convention on both sides of a before/after comparison.
 */
export function estimateCodevalancheAgentDurableEventLogRunBytes(
  events: readonly CodevalancheAgentEvent[],
): number {
  let bytes = 0
  for (const event of events) bytes += estimateCodevalancheAgentDurableEventBytes(event)
  return bytes
}

function estimateCodevalancheAgentDurableEventBytes(event: CodevalancheAgentEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event), "utf8") + 64
  } catch {
    return 1024
  }
}

/**
 * JSON records are trees; freeze once at ingestion so the projection reads
 * never have to traverse the output again. A caller that means to WRITE to what
 * it was handed still takes `list()`, which clones.
 */
export function freezeCodevalancheAgentDurableEventValue<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeCodevalancheAgentDurableEventValue(child)
    Object.freeze(value)
  }
  return value
}
