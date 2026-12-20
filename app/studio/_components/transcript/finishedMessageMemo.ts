/**
 * A finished message's presentation work is computed ONCE per content revision
 * (Lot 3, step 7).
 *
 * `AssistantMessageBody` already memoises structural-document classification with
 * `useMemo`, but a `useMemo` belongs to a component INSTANCE: it dies when the
 * message leaves the rendered window, and the work is done again the moment the
 * reader scrolls it back. The `serialized-document:v1` variant stores only its
 * JSON/YAML classification (or an empty string for ordinary Markdown).
 * With a visible window that happens constantly, which
 * would turn an optimisation into a treadmill.
 *
 * So the memo lives above the components, keyed by the message and by a revision
 * of its own CONTENT. Two properties make that safe:
 *
 * - the key carries the project and the conversation as well as the message id,
 *   so one account's rendered body can never be served for another's;
 * - the key carries a hash of the body, so an edited or re-streamed message is a
 *   different revision and the old render can never be shown for new content.
 *   This is the same rule the conversation resource follows one layer up.
 *
 * Only FINISHED messages belong here. A streaming body changes on every tick, so
 * caching it would store one entry per frame and hit none of them.
 *
 * The store carries a byte budget with least-recently-used eviction and
 * hit/miss/eviction counters, for the same reason the conversation resource does:
 * a memo without a bound is a leak with a friendly name.
 */

/**
 * Four mebibytes of presentation results, in REAL BYTES. The owner's largest
 * measured conversation slice is ~115 KB of source text; this holds many
 * threads' worth of output and stays under the conversation resource's own
 * budget.
 *
 * UNITS (P2, 2026-09-12). This was enforced against `value.length`, a count of
 * UTF-16 CODE UNITS, while the name and this comment said bytes — and the key,
 * which the Map holds for exactly as long as the entry, was not counted at all.
 * At ~80 characters of project, conversation, message id and body hash per key,
 * that was a material share of the residency on small entries. The figure is
 * unchanged; what it counts is now convertible into the same unit as the
 * journal's 128 MiB and the conversation cache's 8 MiB, which is what criterion
 * P2 needs in order to add them up.
 */
export const CODEVALANCHE_FINISHED_MESSAGE_MEMO_BYTE_BUDGET = 4 * 1024 * 1024

/** UTF-16 code units are two bytes each in a V8 two-byte string. */
const BYTES_PER_CODE_UNIT = 2

/**
 * What one Map entry costs beyond its strings. The same flat allowance the
 * journal's index estimator uses
 * (`codevalancheAgentDurableEventLogIndex.ts:579`), so the budgets are on one
 * convention.
 */
const MEMO_ENTRY_OVERHEAD_BYTES = 64

export type CodevalancheFinishedMessageMemo = {
  /** Insertion-ordered, so the first key is the least recently used. */
  entries: Map<string, { value: string; bytes: number }>
  byteBudget: number
  bytes: number
  hits: number
  misses: number
  evictions: number
}

export function createCodevalancheFinishedMessageMemo(
  options: { byteBudget?: number } = {},
): CodevalancheFinishedMessageMemo {
  return {
    entries: new Map(),
    byteBudget: Math.max(1, options.byteBudget ?? CODEVALANCHE_FINISHED_MESSAGE_MEMO_BYTE_BUDGET),
    bytes: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
  }
}

/**
 * FNV-1a over the body. A hash rather than the body itself because the key is
 * held for as long as the entry is, and keying by the text would store every
 * cached message twice.
 */
function hashBody(body: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < body.length; index += 1) {
    hash ^= body.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  // The length rides along: two different bodies that collide on the hash would
  // still have to agree on their length to collide on the key.
  return `${(hash >>> 0).toString(36)}.${body.length.toString(36)}`
}

export function buildCodevalancheFinishedMessageMemoKey(input: {
  messageId: string
  workspaceId: string
  conversationId: string | null
  body: string
  /** Anything else the rendered output depends on, so a flag flip is a new key. */
  variant?: string
}): string {
  return [
    input.workspaceId,
    input.conversationId ?? "",
    input.messageId,
    input.variant ?? "",
    hashBody(input.body),
  ].join("~")
}

export function readCodevalancheFinishedMessageRender(
  memo: CodevalancheFinishedMessageMemo,
  key: string,
): string | null {
  const entry = memo.entries.get(key)
  if (!entry) {
    memo.misses += 1
    return null
  }
  memo.hits += 1
  memo.entries.delete(key)
  memo.entries.set(key, entry)
  return entry.value
}

export function rememberCodevalancheFinishedMessageRender(
  memo: CodevalancheFinishedMessageMemo,
  key: string,
  value: string,
): void {
  const bytes = value.length * BYTES_PER_CODE_UNIT
    + key.length * BYTES_PER_CODE_UNIT
    + MEMO_ENTRY_OVERHEAD_BYTES
  const existing = memo.entries.get(key)
  if (existing) {
    memo.bytes -= existing.bytes
    memo.entries.delete(key)
  }
  // One render larger than the whole budget is not worth emptying the memo for:
  // it is recomputed on demand instead.
  if (bytes > memo.byteBudget) return
  memo.entries.set(key, { value, bytes })
  memo.bytes += bytes
  while (memo.bytes > memo.byteBudget && memo.entries.size > 0) {
    const oldest = memo.entries.keys().next().value
    if (oldest === undefined) break
    const evicted = memo.entries.get(oldest)
    memo.entries.delete(oldest)
    memo.bytes -= evicted?.bytes ?? 0
    memo.evictions += 1
  }
  if (memo.entries.size === 0) memo.bytes = 0
}

/**
 * The one memo the transcript components share.
 *
 * Module-level on purpose: it must outlive every component instance, which is
 * the whole reason it exists. It is per browser tab, holds only rendered output
 * derived from content the tab already has, and is keyed by project and
 * conversation so nothing crosses between them.
 */
let sharedMemo: CodevalancheFinishedMessageMemo | null = null
export function getCodevalancheFinishedMessageMemo(): CodevalancheFinishedMessageMemo {
  sharedMemo ??= createCodevalancheFinishedMessageMemo()
  return sharedMemo
}
