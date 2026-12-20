import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { z } from "zod"

import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import type { CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage } from "./workspaceConversationMessages.ts"

// R14 / REL-02: one conversation's transcript as a log. HEAD names the last
// committed revision; each revision is an immutable commit descriptor plus
// bounded operation pages. Nothing here deletes or rewrites committed history.

type Message = CodevalancheWorkspaceConversationMessage

const CONVERSATION_MESSAGE_PAGE_OPERATIONS = 128
const STORE_ROOT = ".creator/conversation-messages-v2"
const WRITE_CONCURRENCY = 16

const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const identity = { workspaceId: z.string().min(1), conversationId: z.string().min(1) }

export const ConversationMessagePointerSchema = z.object({
  revision: revision.positive(),
  batchId: z.string().uuid(),
  page: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  offset: z.number().int().nonnegative().max(CONVERSATION_MESSAGE_PAGE_OPERATIONS - 1),
}).strict()
export type ConversationMessagePointer = z.infer<typeof ConversationMessagePointerSchema>

/** A checkpoint manifest at a committed revision, and the sha256 of its compact JSON. */
const ConversationMessageCheckpointRefSchema = z.object({
  revision: revision.positive(),
  batchId: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict()
export type ConversationMessageCheckpointRef = z.infer<typeof ConversationMessageCheckpointRefSchema>

export const ConversationMessageHeadSchema = z.object({
  format: z.literal("codevalanche.conversation-messages.head"),
  v: z.literal(2),
  ...identity,
  revision,
  batchId: z.string().uuid().nullable(),
  // The latest checkpoint at or before `revision` (see the checkpoint module)
  // and the operations committed after it. A HEAD written before checkpoints
  // existed has neither; its next commit writes one.
  checkpoint: ConversationMessageCheckpointRefSchema.optional(),
  tailOperations: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict()
export type ConversationMessageHead = z.infer<typeof ConversationMessageHeadSchema>

const CommitSchema = z.object({
  format: z.literal("codevalanche.conversation-messages.commit"),
  v: z.literal(2),
  ...identity,
  revision: revision.positive(),
  batchId: z.string().uuid(),
  previousBatchId: z.string().uuid().nullable(),
  pageCount: z.number().int().positive(),
  operationCount: z.number().int().positive(),
}).strict()
type Commit = z.infer<typeof CommitSchema>

const DiskOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("put"),
    message: z.unknown().optional(),
    // null: inserted at this operation's own position (new row, or a row
    // moved to the end). A pointer: updated in place at that position.
    at: ConversationMessagePointerSchema.nullable(),
    // The newer unbound composer prompt with the same body links to the
    // previous one, so adoption never needs a growing pending list.
    previousPending: ConversationMessagePointerSchema.nullable(),
  }).strict(),
  z.object({ kind: z.literal("remove"), id: z.string().min(1).max(160) }).strict(),
])

const PageSchema = z.object({
  format: z.literal("codevalanche.conversation-messages.page"),
  v: z.literal(2),
  ...identity,
  revision: revision.positive(),
  batchId: z.string().uuid(),
  page: z.number().int().nonnegative(),
  operations: z.array(DiskOperationSchema).min(1).max(CONVERSATION_MESSAGE_PAGE_OPERATIONS),
}).strict()

export type ConversationMessageOperation =
  | { kind: "put"; message: Message; at: ConversationMessagePointer | null; previousPending: ConversationMessagePointer | null }
  | { kind: "remove"; id: string }

export type ConversationMessageStoredRow = { message: Message; order: ConversationMessagePointer }

export function sha256Hex(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

// Directory names are short hash prefixes so absolute paths stay inside the
// classic Windows limit under a typical profile root. Every document still
// records and validates the full workspace and conversation identity, so a
// prefix collision is refused, never mixed.
const STORE_KEY_HEX = 24

export function conversationMessageStoreKey(value: string) {
  return sha256Hex(value).slice(0, STORE_KEY_HEX)
}

export function isConversationMessageStoreKey(value: string) {
  return value.length === STORE_KEY_HEX && /^[a-f0-9]+$/u.test(value)
}

export function conversationMessageStoreDirectory(storeId: string, conversationId: string) {
  return `${conversationMessageStoreGenerationDirectory(storeId)}/${conversationMessageStoreKey(conversationId)}`
}

export function conversationMessageStoreGenerationDirectory(storeId: string) {
  if (!isConversationMessageStoreKey(storeId)) throw new Error("conversation_message_store_id_invalid")
  return `${STORE_ROOT}/${storeId}`
}

export function compareConversationMessagePointers(left: ConversationMessagePointer, right: ConversationMessagePointer) {
  return left.revision - right.revision || left.page - right.page || left.offset - right.offset
}

export function sameConversationMessagePointer(
  left: ConversationMessagePointer | null | undefined,
  right: ConversationMessagePointer | null | undefined,
) {
  if (!left || !right) return left === right
  return left.revision === right.revision && left.batchId === right.batchId
    && left.page === right.page && left.offset === right.offset
}

/** ENOENT alone means absent. A blank, truncated or malformed file is an error, never empty history. */
export async function readConversationMessageStoreJson(filePath: string): Promise<unknown | null> {
  let source: string
  try {
    source = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
  if (source.trim() === "") throw new Error("conversation_message_store_blank_document")
  try {
    return JSON.parse(source) as unknown
  } catch (cause) {
    throw new Error("conversation_message_store_malformed_document", { cause })
  }
}

/**
 * Writes a revision's files before HEAD. Every write settles before a failure
 * is reported: a transaction must never release its HEAD lock while one of its
 * tentative writes is still landing over the next transaction's files.
 */
export async function writeConversationMessageStoreFiles(writes: ReadonlyArray<{ path: string; value: unknown }>) {
  for (let index = 0; index < writes.length; index += WRITE_CONCURRENCY) {
    const settled = await Promise.allSettled(writes.slice(index, index + WRITE_CONCURRENCY)
      .map((write) => writeJsonFileAtomic(write.path, write.value)))
    const failed = settled.find((outcome) => outcome.status === "rejected")
    if (failed) throw (failed as PromiseRejectedResult).reason
  }
}

/** `map` over `items` with at most `limit` reads in flight, results in input order. */
export async function mapConversationMessageStoreBounded<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  for (let index = 0; index < items.length; index += limit) {
    results.push(...await Promise.all(items.slice(index, index + limit).map(map)))
  }
  return results
}

export type ConversationMessageJournalInput = {
  workspaceRoot: string
  workspaceId: string
  conversationId: string
  storeId: string
  parseMessage(value: unknown): Message
  normalizeConversationId(value?: string | null): string
}

export function genesisConversationMessageHead(input: { workspaceId: string; conversationId: string }): ConversationMessageHead {
  return {
    format: "codevalanche.conversation-messages.head",
    v: 2,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    revision: 0,
    batchId: null,
  }
}

export function createConversationMessageJournal(input: ConversationMessageJournalInput) {
  const directory = conversationMessageStoreDirectory(input.storeId, input.conversationId)
  const resolve = (suffix: string) => resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, `${directory}/${suffix}`)
  const commits = new Map<number, Commit>()
  const pages = new Map<string, ConversationMessageOperation[]>()

  function assertIdentity(value: { workspaceId: string; conversationId: string }) {
    if (value.workspaceId !== input.workspaceId || value.conversationId !== input.conversationId) {
      throw new Error("conversation_message_store_identity_mismatch")
    }
  }

  function assertHead(head: ConversationMessageHead) {
    assertIdentity(head)
    if ((head.revision === 0) !== (head.batchId === null)
      || (head.checkpoint && head.checkpoint.revision > head.revision)
      || (head.checkpoint?.revision === head.revision && head.checkpoint.batchId !== head.batchId)) {
      throw new Error("conversation_message_store_head_invalid")
    }
  }

  async function readHead(): Promise<ConversationMessageHead | null> {
    const raw = await readConversationMessageStoreJson(resolve("HEAD.json"))
    if (raw === null) return null
    const head = ConversationMessageHeadSchema.parse(raw)
    assertHead(head)
    return head
  }

  async function readCommit(revisionNumber: number, memo = true): Promise<Commit> {
    const cached = commits.get(revisionNumber)
    if (cached) return cached
    const raw = await readConversationMessageStoreJson(resolve(`commits/${revisionNumber}.json`))
    if (raw === null) throw new Error("conversation_message_store_committed_revision_missing")
    const commit = CommitSchema.parse(raw)
    assertIdentity(commit)
    if (commit.revision !== revisionNumber) throw new Error("conversation_message_store_revision_mismatch")
    if (memo) commits.set(revisionNumber, commit)
    return commit
  }

  async function readPage(commit: Commit, page: number, memo = true): Promise<ConversationMessageOperation[]> {
    if (page >= commit.pageCount) throw new Error("conversation_message_store_page_out_of_range")
    const key = `${commit.revision}:${commit.batchId}:${page}`
    const cached = pages.get(key)
    if (cached) return cached
    const raw = await readConversationMessageStoreJson(resolve(`pages/${commit.revision}-${commit.batchId}-${page}.json`))
    if (raw === null) throw new Error("conversation_message_store_committed_page_missing")
    const parsed = PageSchema.parse(raw)
    assertIdentity(parsed)
    if (parsed.revision !== commit.revision || parsed.batchId !== commit.batchId || parsed.page !== page) {
      throw new Error("conversation_message_store_page_binding_mismatch")
    }
    const expected = page < commit.pageCount - 1
      ? CONVERSATION_MESSAGE_PAGE_OPERATIONS
      : commit.operationCount - (commit.pageCount - 1) * CONVERSATION_MESSAGE_PAGE_OPERATIONS
    if (parsed.operations.length !== expected) throw new Error("conversation_message_store_page_count_mismatch")
    const operations = parsed.operations.map((operation): ConversationMessageOperation => {
      if (operation.kind === "remove") return operation
      const message = input.parseMessage(operation.message)
      if (input.normalizeConversationId(message.conversationId) !== input.conversationId) {
        throw new Error("conversation_message_store_message_binding_mismatch")
      }
      return { kind: "put", message, at: operation.at, previousPending: operation.previousPending }
    })
    if (memo) pages.set(key, operations)
    return operations
  }

  /** True only when the stamp names the canonical commit at that revision under this HEAD. */
  async function isCommitted(head: ConversationMessageHead, stamp: { revision: number; batchId: string }) {
    assertHead(head)
    if (stamp.revision > head.revision) return false
    const commit = await readCommit(stamp.revision)
    if (stamp.revision === head.revision && commit.batchId !== head.batchId) {
      throw new Error("conversation_message_store_head_binding_mismatch")
    }
    return commit.batchId === stamp.batchId
  }

  /** The committed operation a pointer names, or null when its revision was never published. */
  async function operation(head: ConversationMessageHead, pointer: ConversationMessagePointer) {
    if (!await isCommitted(head, pointer)) return null
    const commit = await readCommit(pointer.revision)
    const operations = await readPage(commit, pointer.page)
    const found = operations[pointer.offset]
    if (!found) throw new Error("conversation_message_store_operation_out_of_range")
    return found
  }

  /**
   * Replays committed revisions into current rows. `from` continues a state
   * already verified at an earlier revision of this same chain.
   */
  async function replay(
    head: ConversationMessageHead,
    from?: { revision: number; batchId: string | null; rows: ReadonlyMap<string, ConversationMessageStoredRow> },
  ) {
    assertHead(head)
    const rows = new Map(from?.rows ?? [])
    let previousBatchId = from?.batchId ?? null
    for (let revisionNumber = (from?.revision ?? 0) + 1; revisionNumber <= head.revision; revisionNumber += 1) {
      const commit = await readCommit(revisionNumber, false)
      if (commit.previousBatchId !== previousBatchId) throw new Error("conversation_message_store_commit_chain_mismatch")
      for (let page = 0; page < commit.pageCount; page += 1) {
        const operations = await readPage(commit, page, false)
        for (const [offset, entry] of operations.entries()) {
          applyConversationMessageOperation(rows, entry, { revision: revisionNumber, batchId: commit.batchId, page, offset })
        }
      }
      previousBatchId = commit.batchId
    }
    if (previousBatchId !== head.batchId) throw new Error("conversation_message_store_head_binding_mismatch")
    return rows
  }

  function allocate(head: ConversationMessageHead) {
    assertHead(head)
    const next = head.revision + 1
    if (!Number.isSafeInteger(next)) throw new Error("conversation_message_store_revision_exhausted")
    const batchId = randomUUID()
    return {
      revision: next,
      batchId,
      pointerAt: (ordinal: number): ConversationMessagePointer => ({
        revision: next,
        batchId,
        page: Math.floor(ordinal / CONVERSATION_MESSAGE_PAGE_OPERATIONS),
        offset: ordinal % CONVERSATION_MESSAGE_PAGE_OPERATIONS,
      }),
      head: ConversationMessageHeadSchema.parse({ ...head, revision: next, batchId }),
    }
  }

  /** Pages and the commit descriptor; the caller publishes HEAD last. */
  function revisionWrites(
    allocation: ReturnType<typeof allocate>,
    previousBatchId: string | null,
    operations: readonly ConversationMessageOperation[],
  ) {
    if (operations.length === 0) throw new Error("conversation_message_store_empty_revision")
    const pageCount = Math.ceil(operations.length / CONVERSATION_MESSAGE_PAGE_OPERATIONS)
    const writes: Array<{ path: string; value: unknown }> = []
    for (let page = 0; page < pageCount; page += 1) {
      writes.push({
        path: resolve(`pages/${allocation.revision}-${allocation.batchId}-${page}.json`),
        value: {
          format: "codevalanche.conversation-messages.page", v: 2,
          workspaceId: input.workspaceId, conversationId: input.conversationId,
          revision: allocation.revision, batchId: allocation.batchId, page,
          operations: operations.slice(page * CONVERSATION_MESSAGE_PAGE_OPERATIONS, (page + 1) * CONVERSATION_MESSAGE_PAGE_OPERATIONS),
        },
      })
    }
    writes.push({
      path: resolve(`commits/${allocation.revision}.json`),
      value: {
        format: "codevalanche.conversation-messages.commit", v: 2,
        workspaceId: input.workspaceId, conversationId: input.conversationId,
        revision: allocation.revision, batchId: allocation.batchId, previousBatchId,
        pageCount, operationCount: operations.length,
      },
    })
    return writes
  }

  return { directory, resolve, assertHead, readHead, isCommitted, operation, replay, allocate, revisionWrites }
}

export type ConversationMessageJournal = ReturnType<typeof createConversationMessageJournal>

export function applyConversationMessageOperation(
  rows: Map<string, ConversationMessageStoredRow>,
  entry: ConversationMessageOperation,
  pointer: ConversationMessagePointer,
) {
  if (entry.kind === "remove") {
    if (!rows.delete(entry.id)) throw new Error("conversation_message_store_remove_missing")
    return
  }
  if (entry.at === null) {
    rows.delete(entry.message.id)
    rows.set(entry.message.id, { message: entry.message, order: pointer })
    return
  }
  const existing = rows.get(entry.message.id)
  if (!existing || !sameConversationMessagePointer(existing.order, entry.at)) {
    throw new Error("conversation_message_store_order_mismatch")
  }
  rows.set(entry.message.id, { message: entry.message, order: entry.at })
}
