import { getEnvironment } from '../../config/environment.ts'
import {
  readConversationMessageCheckpoint,
  type ConversationMessageCheckpointContext,
  type ConversationMessageSegmentRef,
} from "./workspaceConversationMessageCheckpoint.ts"
import type { ConversationMessageHead, ConversationMessageStoredRow } from "./workspaceConversationMessageJournal.ts"

// R14 read cost: committed revisions are immutable, so a conversation's rows
// at one exact HEAD (revision and batch) never change and can be kept. The
// cache is bounded by an estimate of the memory those rows take, not by a
// conversation count: message bodies can be large, and the former 256-entry
// bound made a workspace with one conversation more than that replay every
// conversation on every listing.

type Row = ConversationMessageStoredRow
type CachedState = {
  workspaceId: string
  revision: number
  batchId: string | null
  rows: ReadonlyMap<string, Row>
  cost: number
}

/**
 * About 64 MiB of decoded transcript: every row as the UTF-16 size of its
 * serialized form plus a fixed allowance per row and per conversation. The
 * bound the cache replaced (20,000 rows of any size) could hold several times
 * that with long agent answers.
 */
const CONVERSATION_MESSAGE_READ_CACHE_MAX_COST = 64 * 1024 * 1024
let testMaxCost: number | null = null
const maxCost = () => testMaxCost ?? CONVERSATION_MESSAGE_READ_CACHE_MAX_COST

// A row is immutable once read (an operation replaces it with a new object),
// and a state continued from a cached one shares its unchanged rows, so each
// row is measured once, when it first enters a cached state.
const rowCosts = new WeakMap<Row, number>()

/**
 * Everything the row keeps, whatever the schema bounds or does not (a run id
 * has no maximum; attachment summaries carry paths): JSON never writes a
 * string shorter than its UTF-16 length, so no field's text is undercounted.
 */
function rowCost(row: Row) {
  let cost = rowCosts.get(row)
  if (cost === undefined) {
    cost = 768 + 2 * JSON.stringify(row).length
    rowCosts.set(row, cost)
  }
  return cost
}

function estimateCost(rows: ReadonlyMap<string, Row>) {
  const limit = maxCost()
  let cost = 512
  for (const row of rows.values()) {
    cost += rowCost(row)
    // Over the budget is never kept: the rest need not be measured.
    if (cost > limit) break
  }
  return cost
}

class ConversationMessageReadCache {
  #entries = new Map<string, CachedState>()
  #cost = 0

  get(key: string) {
    const entry = this.#entries.get(key)
    if (entry) {
      this.#entries.delete(key)
      this.#entries.set(key, entry)
    }
    return entry
  }

  /**
   * Keeps a committed state, evicting the least recently used. A listing names
   * the states it is walking: it evicts only states outside that walk, so a
   * walk larger than the budget keeps the part that fits instead of evicting
   * each state just before the next pass needs it.
   */
  set(key: string, state: Omit<CachedState, "cost">, walking?: ReadonlySet<string>) {
    const existing = this.#entries.get(key)
    if (existing && existing.workspaceId === state.workspaceId && existing.revision > state.revision) return
    if (existing) {
      this.#entries.delete(key)
      this.#cost -= existing.cost
    }
    const cost = estimateCost(state.rows)
    if (cost > maxCost()) return
    for (const [candidate, entry] of this.#entries) {
      if (this.#cost + cost <= maxCost()) break
      if (walking?.has(candidate)) continue
      this.#entries.delete(candidate)
      this.#cost -= entry.cost
    }
    if (this.#cost + cost > maxCost()) return
    this.#entries.set(key, { ...state, cost })
    this.#cost += cost
  }

  clear() {
    this.#entries.clear()
    this.#cost = 0
  }
}

// On globalThis because Next can give each route its own copy of this module.
const readCacheCell = globalThis as typeof globalThis & {
  __codevalancheConversationMessageReadCacheV2?: ConversationMessageReadCache
}
const readCache = readCacheCell.__codevalancheConversationMessageReadCacheV2 ??= new ConversationMessageReadCache()

/** Test seam: a smaller budget, on an emptied cache, for the duration of `run`. Unavailable outside NODE_ENV=test. */
export async function withConversationMessageReadCacheBudgetForTest<T>(cost: number, run: () => Promise<T>): Promise<T> {
  if (getEnvironment().NODE_ENV !== "test") throw new Error("conversation_message_read_cache_budget_test_only")
  if (testMaxCost !== null) throw new Error("conversation_message_read_cache_budget_nested")
  testMaxCost = cost
  readCache.clear()
  try {
    return await run()
  } finally {
    testMaxCost = null
    readCache.clear()
  }
}

export type ConversationMessageReadState = {
  rows: ReadonlyMap<string, Row>
  /** The segments of the checkpoint this state was just read and verified from, if it was. */
  segments: readonly ConversationMessageSegmentRef[] | null
}

/**
 * Committed rows at `head`, never writing: the cached state at this exact
 * HEAD; else the nearest verified start (an earlier cached state of the same
 * chain, or HEAD's checkpoint) plus the revisions after it; else, when the
 * checkpoint is absent or does not verify, every revision.
 */
export async function readConversationMessageState(
  context: ConversationMessageCheckpointContext,
  head: ConversationMessageHead,
  walking?: ReadonlySet<string>,
): Promise<ConversationMessageReadState> {
  const { journal } = context
  journal.assertHead(head)
  if (head.revision === 0) return { rows: new Map(), segments: null }
  const key = journal.resolve("HEAD.json")
  const cached = readCache.get(key)
  const usable = cached?.workspaceId === head.workspaceId ? cached : undefined
  if (usable && usable.revision === head.revision && usable.batchId === head.batchId) return { rows: usable.rows, segments: null }
  const state = await loadConversationMessageState(context, head, usable && usable.revision < head.revision ? usable : null)
  readCache.set(key, { workspaceId: head.workspaceId, revision: head.revision, batchId: head.batchId, rows: state.rows }, walking)
  return state
}

async function loadConversationMessageState(
  context: ConversationMessageCheckpointContext,
  head: ConversationMessageHead,
  cached: CachedState | null,
): Promise<ConversationMessageReadState> {
  const { journal } = context
  const checkpoint = head.checkpoint ?? null
  if (cached && cached.revision >= (checkpoint?.revision ?? 0)) {
    try {
      return { rows: await journal.replay(head, cached), segments: null }
    } catch {
      // A cached state from a chain this store no longer holds: read from disk.
    }
  }
  if (checkpoint) {
    // Verified in full, its batch included against the canonical commit at
    // its revision; otherwise the full replay below accepts or refuses HEAD.
    const verified = await readConversationMessageCheckpoint(context, head, checkpoint)
    if (verified) {
      const from = { revision: checkpoint.revision, batchId: checkpoint.batchId, rows: verified.rows }
      return { rows: await journal.replay(head, from), segments: verified.segments }
    }
  }
  return { rows: await journal.replay(head), segments: null }
}
