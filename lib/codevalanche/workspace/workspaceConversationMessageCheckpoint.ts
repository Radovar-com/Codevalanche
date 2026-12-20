import { getEnvironment } from '../../config/environment.ts'
import { z } from "zod"

import {
  compareConversationMessagePointers,
  ConversationMessagePointerSchema,
  mapConversationMessageStoreBounded,
  readConversationMessageStoreJson,
  sameConversationMessagePointer,
  sha256Hex,
  type ConversationMessageCheckpointRef,
  type ConversationMessageHead,
  type ConversationMessageJournal,
  type ConversationMessagePointer,
  type ConversationMessageStoredRow,
} from "./workspaceConversationMessageJournal.ts"
import type { CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage } from "./workspaceConversationMessages.ts"

// R14 read cost: a checkpoint is a conversation's whole committed row state at
// one revision, so a cold read is that state plus a bounded tail of revisions
// instead of every revision since the first. It is derived data: written on
// the write path under the HEAD lock, through the same native writer, before
// the HEAD that names it, so it is part of nothing until that HEAD lands. Its
// rows sit in immutable segments that later checkpoints reuse while their rows
// are unchanged, so a checkpoint writes what changed since the previous one,
// not the whole history. Nothing here deletes or rewrites a file, and a
// checkpoint that does not verify in full is never used.

type Message = CodevalancheWorkspaceConversationMessage
type Row = ConversationMessageStoredRow

export type ConversationMessageCheckpointPolicy = {
  /** A new checkpoint at least every this many revisions... */
  everyRevisions: number
  /** ...or once the operations committed after the last one reach this many. */
  tailOperations: number
  /** Segment capacity in rows and in serialized characters; a larger row stands alone. */
  segmentRows: number
  segmentChars: number
}

const DEFAULT_POLICY: ConversationMessageCheckpointPolicy = Object.freeze({
  everyRevisions: 32,
  tailOperations: 1_024,
  segmentRows: 128,
  segmentChars: 1 << 20,
})
let testPolicy: ConversationMessageCheckpointPolicy | null = null

/** Test seam: a smaller policy for the duration of `run`. Unavailable outside NODE_ENV=test. */
export async function withConversationMessageCheckpointPolicyForTest<T>(
  policy: Partial<ConversationMessageCheckpointPolicy>,
  run: () => Promise<T>,
): Promise<T> {
  if (getEnvironment().NODE_ENV !== "test") throw new Error("conversation_message_checkpoint_policy_test_only")
  if (testPolicy !== null) throw new Error("conversation_message_checkpoint_policy_nested")
  testPolicy = { ...DEFAULT_POLICY, ...policy }
  try {
    return await run()
  } finally {
    testPolicy = null
  }
}

const MANIFEST_FORMAT = "codevalanche.conversation-messages.checkpoint"
const SEGMENT_FORMAT = "codevalanche.conversation-messages.segment"
const identity = { workspaceId: z.string().min(1), conversationId: z.string().min(1) }
const position = { revision: z.number().int().positive(), batchId: z.string().uuid() }

const SegmentRefSchema = z.object({
  ...position,
  index: z.number().int().nonnegative(),
  rows: z.number().int().positive(),
  chars: z.number().int().nonnegative(),
  last: ConversationMessagePointerSchema,
  // sha256 of the segment's `rows` array as compact JSON.
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict()
export type ConversationMessageSegmentRef = z.infer<typeof SegmentRefSchema>

const ManifestSchema = z.object({
  format: z.literal(MANIFEST_FORMAT),
  v: z.literal(2),
  ...identity,
  ...position,
  rows: z.number().int().nonnegative(),
  segments: z.array(SegmentRefSchema),
}).strict()

const SegmentSchema = z.object({
  format: z.literal(SEGMENT_FORMAT),
  v: z.literal(2),
  ...identity,
  ...position,
  index: z.number().int().nonnegative(),
  rows: z.array(z.object({ message: z.unknown().optional(), order: ConversationMessagePointerSchema }).strict()).min(1),
}).strict()

export type ConversationMessageCheckpointContext = {
  journal: ConversationMessageJournal
  workspaceId: string
  conversationId: string
  parseMessage(value: unknown): Message
  normalizeConversationId(value?: string | null): string
}

const manifestPath = (journal: ConversationMessageJournal, at: { revision: number; batchId: string }) =>
  journal.resolve(`checkpoints/${at.revision}-${at.batchId}.json`)
const segmentPath = (journal: ConversationMessageJournal, at: { revision: number; batchId: string; index: number }) =>
  journal.resolve(`segments/${at.revision}-${at.batchId}-${at.index}.json`)

/** True when the revision about to commit with `operationCount` operations must carry a new checkpoint. */
export function conversationMessageCheckpointDue(head: ConversationMessageHead, operationCount: number) {
  const policy = testPolicy ?? DEFAULT_POLICY
  // A HEAD written before checkpoints existed does not count its tail: fold it now.
  const tail = head.revision === 0 ? 0 : head.tailOperations
  if (tail === undefined) return true
  return head.revision + 1 - (head.checkpoint?.revision ?? 0) >= policy.everyRevisions
    || tail + operationCount >= policy.tailOperations
}

/** The HEAD a revision publishes: the new or carried checkpoint, and the operations committed after it. */
export function conversationMessageHeadWithCheckpoint(
  next: ConversationMessageHead,
  previous: ConversationMessageHead,
  operationCount: number,
  checkpoint: ConversationMessageCheckpointRef | null,
): ConversationMessageHead {
  const head: ConversationMessageHead = {
    format: next.format, v: next.v, workspaceId: next.workspaceId, conversationId: next.conversationId,
    revision: next.revision, batchId: next.batchId,
  }
  const kept = checkpoint ?? previous.checkpoint ?? null
  if (kept) head.checkpoint = kept
  head.tailOperations = checkpoint ? 0 : (previous.revision === 0 ? 0 : previous.tailOperations ?? 0) + operationCount
  return head
}

function assertIdentity(context: ConversationMessageCheckpointContext, value: { workspaceId: string; conversationId: string }) {
  if (value.workspaceId !== context.workspaceId || value.conversationId !== context.conversationId) {
    throw new Error("conversation_message_checkpoint_identity_mismatch")
  }
}

async function readManifest(context: ConversationMessageCheckpointContext, ref: ConversationMessageCheckpointRef) {
  const raw = await readConversationMessageStoreJson(manifestPath(context.journal, ref))
  if (raw === null) throw new Error("conversation_message_checkpoint_missing")
  if (sha256Hex(JSON.stringify(raw)) !== ref.sha256) throw new Error("conversation_message_checkpoint_mismatch")
  const manifest = ManifestSchema.parse(raw)
  assertIdentity(context, manifest)
  if (manifest.revision !== ref.revision || manifest.batchId !== ref.batchId) {
    throw new Error("conversation_message_checkpoint_mismatch")
  }
  return manifest
}

// Checkpoints this process found unusable: a writer must not reuse their
// segments even when its own state came from the cache.
const untrustedManifests = new Set<string>()

function distrust(context: ConversationMessageCheckpointContext, ref: ConversationMessageCheckpointRef) {
  if (untrustedManifests.size >= 1_024) untrustedManifests.clear()
  untrustedManifests.add(manifestPath(context.journal, ref))
}

/**
 * The rows a checkpoint holds, or null when anything about it is missing,
 * truncated, malformed, differs from what HEAD and its manifest recorded, or
 * names a batch other than the canonical commit at its revision. The caller
 * then replays every revision instead: a checkpoint is never used unverified,
 * and a broken one never hides committed history.
 */
export async function readConversationMessageCheckpoint(
  context: ConversationMessageCheckpointContext,
  head: ConversationMessageHead,
  ref: ConversationMessageCheckpointRef,
): Promise<{ rows: Map<string, Row>; segments: ConversationMessageSegmentRef[] } | null> {
  try {
    // Authority first. The hashes below prove what the checkpoint holds, not
    // that its batch is the one committed at its revision; and a checkpoint at
    // HEAD has no tail commit whose link would prove it. One small read of the
    // canonical commit descriptor settles it whatever the tail.
    if (!await context.journal.isCommitted(head, ref)) throw new Error("conversation_message_checkpoint_uncommitted")
    const manifest = await readManifest(context, ref)
    const sources = await mapConversationMessageStoreBounded(manifest.segments, 8,
      (segment) => readConversationMessageStoreJson(segmentPath(context.journal, segment)))
    const rows = new Map<string, Row>()
    let previous: ConversationMessagePointer | null = null
    for (const [offset, segment] of manifest.segments.entries()) {
      const raw = sources[offset]
      if (raw === null) throw new Error("conversation_message_checkpoint_segment_missing")
      const parsed = SegmentSchema.parse(raw)
      assertIdentity(context, parsed)
      if (parsed.revision !== segment.revision || parsed.batchId !== segment.batchId || parsed.index !== segment.index
        || segment.revision > ref.revision || parsed.rows.length !== segment.rows
        || sha256Hex(JSON.stringify((raw as { rows: unknown }).rows)) !== segment.sha256) {
        throw new Error("conversation_message_checkpoint_segment_mismatch")
      }
      for (const entry of parsed.rows) {
        const message = context.parseMessage(entry.message)
        if (context.normalizeConversationId(message.conversationId) !== context.conversationId
          || entry.order.revision > segment.revision || rows.has(message.id)
          || (previous && compareConversationMessagePointers(entry.order, previous) <= 0)) {
          throw new Error("conversation_message_checkpoint_row_invalid")
        }
        rows.set(message.id, { message, order: entry.order })
        previous = entry.order
      }
      if (!sameConversationMessagePointer(previous, segment.last)) throw new Error("conversation_message_checkpoint_segment_mismatch")
    }
    if (rows.size !== manifest.rows) throw new Error("conversation_message_checkpoint_mismatch")
    return { rows, segments: manifest.segments }
  } catch {
    distrust(context, ref)
    return null
  }
}

/**
 * Segments the next checkpoint may reuse. `verified` are the ones this
 * transaction just read and checked; otherwise HEAD's manifest names them,
 * unless this process already found that checkpoint unusable.
 */
export async function conversationMessageCheckpointBase(
  context: ConversationMessageCheckpointContext,
  head: ConversationMessageHead,
  verified: readonly ConversationMessageSegmentRef[] | null,
): Promise<readonly ConversationMessageSegmentRef[]> {
  if (verified) return verified
  const ref = head.checkpoint
  if (!ref || untrustedManifests.has(manifestPath(context.journal, ref))) return []
  try {
    return (await readManifest(context, ref)).segments
  } catch {
    distrust(context, ref)
    return []
  }
}

type Entry = { value: Row; json: string }

function entryOf(row: Row): Entry {
  const value = { message: row.message, order: row.order }
  return { value, json: JSON.stringify(value) }
}

const hashEntries = (entries: readonly Entry[]) => sha256Hex(`[${entries.map((entry) => entry.json).join(",")}]`)

/**
 * The files of a checkpoint at `revision`/`batchId` holding `rows` (the state
 * after that revision) and the reference HEAD publishes for it. A base segment
 * is reused only when the same rows, byte for byte, still sit in its range; a
 * still-open last segment is rewritten with the newest rows.
 */
export function planConversationMessageCheckpoint(
  context: ConversationMessageCheckpointContext,
  input: { revision: number; batchId: string; rows: ReadonlyMap<string, Row>; base: readonly ConversationMessageSegmentRef[] },
) {
  const { segmentRows, segmentChars } = testPolicy ?? DEFAULT_POLICY
  const { revision, batchId } = input
  const entries = [...input.rows.values()].map(entryOf)
  const segments: ConversationMessageSegmentRef[] = []
  const writes: Array<{ path: string; value: unknown }> = []
  let pending: Entry[] = []

  function flush() {
    let chunk: Entry[] = []
    let chars = 0
    const emit = () => {
      if (chunk.length === 0) return
      const ref: ConversationMessageSegmentRef = {
        revision, batchId, index: writes.length, rows: chunk.length, chars,
        last: chunk[chunk.length - 1].value.order, sha256: hashEntries(chunk),
      }
      writes.push({
        path: segmentPath(context.journal, ref),
        value: {
          format: SEGMENT_FORMAT, v: 2, workspaceId: context.workspaceId, conversationId: context.conversationId,
          revision, batchId, index: ref.index, rows: chunk.map((entry) => entry.value),
        },
      })
      segments.push(ref)
      chunk = []
      chars = 0
    }
    for (const entry of pending) {
      if (chunk.length >= segmentRows || (chunk.length > 0 && chars + entry.json.length > segmentChars)) emit()
      chunk.push(entry)
      chars += entry.json.length
    }
    emit()
    pending = []
  }

  let cursor = 0
  let reopenable: Entry[] | null = null
  for (const ref of input.base) {
    const group: Entry[] = []
    while (cursor < entries.length && compareConversationMessagePointers(entries[cursor].value.order, ref.last) <= 0) {
      group.push(entries[cursor])
      cursor += 1
    }
    if (group.length === ref.rows && hashEntries(group) === ref.sha256) {
      flush()
      segments.push(ref)
      reopenable = ref.rows < segmentRows && ref.chars < segmentChars ? group : null
    } else {
      pending.push(...group)
      reopenable = null
    }
  }
  if (cursor < entries.length && pending.length === 0 && reopenable) {
    segments.pop()
    pending.push(...reopenable)
  }
  pending.push(...entries.slice(cursor))
  flush()

  const manifest = {
    format: MANIFEST_FORMAT, v: 2, workspaceId: context.workspaceId, conversationId: context.conversationId,
    revision, batchId, rows: entries.length, segments,
  }
  writes.push({ path: manifestPath(context.journal, { revision, batchId }), value: manifest })
  const ref: ConversationMessageCheckpointRef = { revision, batchId, sha256: sha256Hex(JSON.stringify(manifest)) }
  return { ref, writes }
}
