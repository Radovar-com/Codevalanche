import fs from "node:fs/promises"
import { mutateConversationSearchIndex } from "./workspaceConversationSearchIndex.ts"
import { isDeepStrictEqual } from "node:util"

import type { ZodType } from "zod"

import {
  conversationMessageCheckpointBase,
  conversationMessageCheckpointDue,
  conversationMessageHeadWithCheckpoint,
  planConversationMessageCheckpoint,
  type ConversationMessageCheckpointContext,
} from "./workspaceConversationMessageCheckpoint.ts"
import { planConversationMessageStorageDedupeToFixpoint } from "./workspaceConversationMessageDedupe.ts"
import {
  conversationMessagePendingKey,
  conversationMessageRunKey,
  createConversationMessageIndex,
} from "./workspaceConversationMessageIndex.ts"
import {
  applyConversationMessageOperation,
  compareConversationMessagePointers,
  conversationMessageStoreDirectory,
  conversationMessageStoreGenerationDirectory,
  conversationMessageStoreKey,
  ConversationMessageHeadSchema,
  createConversationMessageJournal,
  genesisConversationMessageHead,
  isConversationMessageStoreKey,
  mapConversationMessageStoreBounded,
  readConversationMessageStoreJson,
  sameConversationMessagePointer,
  writeConversationMessageStoreFiles,
  type ConversationMessageHead,
  type ConversationMessageJournal,
  type ConversationMessageOperation,
  type ConversationMessagePointer,
  type ConversationMessageStoredRow,
} from "./workspaceConversationMessageJournal.ts"
import type { CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage } from "./workspaceConversationMessages.ts"
import { readConversationMessageState } from "./workspaceConversationMessageReadState.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"

// R14 / REL-02: conversation-local message storage. No row count limit and no
// retention: a conversation keeps every message until an explicit turn
// removal, and one conversation can never evict another. A mutation reads only
// the rows it can affect and writes its own bounded revision; every few
// revisions it also writes a checkpoint so that a cold read stays bounded.

type Message = CodevalancheWorkspaceConversationMessage
type Row = ConversationMessageStoredRow
type SelectedRow = Row & { pointer: ConversationMessagePointer }

export type ConversationMessageStoreInput = {
  workspaceRoot: string
  workspaceId: string
  conversationId: string
  storeId: string
}

export type ConversationMessageStoreDependencies = {
  parseMessage(value: unknown): Message
  normalizeConversationId(value?: string | null): string
}

/** Rows a mutation may touch: by message id, by run (both roles), and the newest unbound prompts with a body. */
export type ConversationMessageSelection = {
  messageIds?: readonly string[]
  runIds?: readonly string[]
  pendingBodies?: readonly string[]
}

export function createWorkspaceConversationMessageStore(input: ConversationMessageStoreInput & ConversationMessageStoreDependencies) {
  const directory = conversationMessageStoreDirectory(input.storeId, input.conversationId)
  const genesis = genesisConversationMessageHead(input)
  const headLedger = createBoundedJsonLedger<ConversationMessageHead, ConversationMessageHead>({
    relativePath: `${directory}/HEAD.json`,
    entrySchema: ConversationMessageHeadSchema as ZodType<ConversationMessageHead>,
    max: 1,
    document: {
      schema: ConversationMessageHeadSchema as ZodType<ConversationMessageHead>,
      getEntries: (head) => [head],
      build: ({ previousDocument }) => previousDocument ?? genesis,
    },
  })
  const ledgerInput = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot }
  const checkpointContext = (journal: ConversationMessageJournal): ConversationMessageCheckpointContext => ({
    journal,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    parseMessage: input.parseMessage,
    normalizeConversationId: input.normalizeConversationId,
  })

  function transaction(head: ConversationMessageHead) {
    const journal = createConversationMessageJournal(input)
    journal.assertHead(head)
    const index = createConversationMessageIndex({ workspaceId: input.workspaceId, conversationId: input.conversationId, head, journal })
    const byId = new Map<string, SelectedRow | null>()

    async function rowById(id: string): Promise<SelectedRow | null> {
      if (byId.has(id)) return byId.get(id) ?? null
      const pointer = await index.committed("id", id)
      let row: SelectedRow | null = null
      if (pointer) {
        const operation = await journal.operation(head, pointer)
        if (!operation) throw new Error("conversation_message_store_index_uncommitted")
        const operationId = operation.kind === "put" ? operation.message.id : operation.id
        if (operationId !== id) throw new Error("conversation_message_store_index_message_mismatch")
        if (operation.kind === "put") row = { message: operation.message, order: operation.at ?? pointer, pointer }
      }
      byId.set(id, row)
      return row
    }

    async function rowByRun(runId: string, role: "user" | "assistant") {
      const pointer = await index.committed("run", conversationMessageRunKey(runId, role))
      if (!pointer) return null
      const operation = await journal.operation(head, pointer)
      if (!operation) throw new Error("conversation_message_store_index_uncommitted")
      const row = await rowById(operation.kind === "put" ? operation.message.id : operation.id)
      return row && row.message.runId === runId && row.message.role === role ? row : null
    }

    /** Newest-first unbound prompts with this body, validated against `current` row state. */
    async function pending(key: string, limit: number, current: (id: string) => Promise<Row | null>) {
      const found: Array<{ pointer: ConversationMessagePointer; row: Row }> = []
      let pointer = await index.committed("body", key)
      let newer: ConversationMessagePointer | null = null
      while (pointer && found.length < limit) {
        if (newer && compareConversationMessagePointers(pointer, newer) >= 0) {
          throw new Error("conversation_message_store_pending_chain_order")
        }
        const operation = await journal.operation(head, pointer)
        if (!operation || operation.kind !== "put" || operation.at !== null) {
          throw new Error("conversation_message_store_pending_chain_invalid")
        }
        const row = await current(operation.message.id)
        if (row && sameConversationMessagePointer(row.order, pointer) && conversationMessagePendingKey(row.message) === key) {
          found.push({ pointer, row })
        }
        newer = pointer
        pointer = operation.previousPending
      }
      return found
    }

    async function select(selection: ConversationMessageSelection) {
      const rows = new Map<string, SelectedRow>()
      const resolvedIds = new Set<string>()
      const resolvedRuns = new Set<string>()
      for (const id of new Set(selection.messageIds ?? [])) {
        resolvedIds.add(id)
        const row = await rowById(id)
        if (row) rows.set(id, row)
      }
      for (const runId of new Set(selection.runIds ?? [])) {
        for (const role of ["user", "assistant"] as const) {
          resolvedRuns.add(conversationMessageRunKey(runId, role))
          const row = await rowByRun(runId, role)
          if (row) rows.set(row.message.id, row)
        }
      }
      const pendingCounts = new Map<string, number>()
      for (const body of selection.pendingBodies ?? []) {
        const key = conversationMessagePendingKey({ role: "user", runId: null, body })!
        pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + 1)
      }
      for (const [key, count] of pendingCounts) {
        for (const entry of await pending(key, count, rowById)) rows.set(entry.row.message.id, entry.row as SelectedRow)
      }
      for (const row of rows.values()) {
        resolvedIds.add(row.message.id)
        if (row.message.runId) resolvedRuns.add(conversationMessageRunKey(row.message.runId, row.message.role))
      }
      const ordered = [...rows.values()].sort((left, right) => compareConversationMessagePointers(left.order, right.order))
      return { rows: ordered, resolvedIds, resolvedRuns }
    }

    return { head, journal, index, rowById, pending, select }
  }

  async function assertDurableHead(head: ConversationMessageHead) {
    const journal = createConversationMessageJournal(input)
    const durable = await journal.readHead()
    if (durable === null ? head.revision !== 0 : !isDeepStrictEqual(durable, head)) {
      throw new Error("conversation_message_store_head_changed")
    }
    journal.assertHead(head)
  }

  async function update(
    selection: ConversationMessageSelection,
    updater: (existing: Message[]) => Message[],
    assertBeforeCommit?: () => void,
    assertCurrentHead?: (head: ConversationMessageHead) => void,
  ): Promise<Message[]> {
    return mutateConversationSearchIndex(input, async () => {
      let result: Message[] = []
      let removed: Message[] = []
      await headLedger.updateDocument({
        ...ledgerInput,
        ...(assertBeforeCommit ? { assertBeforeCommit } : {}),
        updater: async (head) => {
          await assertDurableHead(head)
          assertCurrentHead?.(head)
          const tx = transaction(head)
          const selected = await tx.select(selection)
          const next = updater(selected.rows.map((row) => row.message)).map((message) => input.parseMessage(message))
          for (const message of next) {
            if (input.normalizeConversationId(message.conversationId) !== input.conversationId) {
              throw new Error("conversation_message_store_mutation_binding_mismatch")
            }
            if (!selected.resolvedIds.has(message.id)
              || (message.runId && !selected.resolvedRuns.has(conversationMessageRunKey(message.runId, message.role)))) {
              throw new Error("conversation_message_store_selection_incomplete")
            }
          }
          const plan = planConversationMessageMutation(selected.rows, next, input.normalizeConversationId)
          removed = selected.rows.map(row => row.message)
          result = plan.result
          return plan.operations.length === 0 ? head : commitPlan(tx, plan.operations, selection)
        },
      })
      return { result, remove: removed, put: result }
    })
  }

  async function commitPlan(
    tx: ReturnType<typeof transaction>,
    planned: PlannedConversationMessageOperation[],
    selection: ConversationMessageSelection,
  ) {
    const allocation = tx.journal.allocate(tx.head)
    const after = new Map<string, Row | null>()
    planned.forEach((operation, ordinal) => {
      if (operation.kind === "remove") after.set(operation.row.message.id, null)
      else after.set(operation.message.id, { message: operation.message, order: operation.at ?? allocation.pointerAt(ordinal) })
    })
    const current = async (id: string) => after.has(id) ? after.get(id) ?? null : tx.rowById(id)
    const firstValid = async (key: string) => (await tx.pending(key, 1, current))[0]?.pointer ?? null

    const bodies = new Set<string>()
    for (const body of selection.pendingBodies ?? []) bodies.add(conversationMessagePendingKey({ role: "user", runId: null, body })!)
    const operations: ConversationMessageOperation[] = []
    const lastInsertion = new Map<string, ConversationMessagePointer>()
    // A run key one row gives up in this batch may be taken by another row in
    // the same batch: the row that holds it afterwards must win the record.
    const heldRunKeys = new Map<string, ConversationMessagePointer>()
    const releasedRunKeys = new Map<string, ConversationMessagePointer>()
    for (const [ordinal, operation] of planned.entries()) {
      const pointer = allocation.pointerAt(ordinal)
      const before = operation.kind === "remove" ? operation.row.message : operation.before?.message ?? null
      const beforeKey = before ? conversationMessagePendingKey(before) : null
      if (beforeKey) bodies.add(beforeKey)
      if (before?.runId) releasedRunKeys.set(conversationMessageRunKey(before.runId, before.role), pointer)
      if (operation.kind === "remove") {
        operations.push({ kind: "remove", id: operation.row.message.id })
        await tx.index.stage("id", operation.row.message.id, pointer)
        continue
      }
      const message = operation.message
      const key = conversationMessagePendingKey(message)
      if (operation.at !== null && key !== null && key !== beforeKey) {
        // An in-place edit that turns a row into a different unbound prompt
        // would need a chain position it never had; no caller does this.
        throw new Error("conversation_message_store_pending_in_place_unsupported")
      }
      let previousPending: ConversationMessagePointer | null = null
      if (operation.at === null && key !== null) {
        bodies.add(key)
        previousPending = lastInsertion.get(key) ?? await firstValid(key)
        lastInsertion.set(key, pointer)
      }
      operations.push({ kind: "put", message, at: operation.at, previousPending })
      await tx.index.stage("id", message.id, pointer)
      if (message.runId) heldRunKeys.set(conversationMessageRunKey(message.runId, message.role), pointer)
    }
    for (const [runKey, pointer] of releasedRunKeys) {
      if (!heldRunKeys.has(runKey)) await tx.index.stage("run", runKey, pointer)
    }
    for (const [runKey, pointer] of heldRunKeys) await tx.index.stage("run", runKey, pointer)
    for (const key of bodies) {
      const head = lastInsertion.get(key) ?? await firstValid(key)
      if (!sameConversationMessagePointer(head, await tx.index.committed("body", key))) await tx.index.stage("body", key, head)
    }
    const checkpoint = conversationMessageCheckpointDue(tx.head, operations.length)
      ? await planCheckpoint(tx, allocation, operations)
      : null
    await writeConversationMessageStoreFiles([
      ...tx.journal.revisionWrites(allocation, tx.head.batchId, operations),
      ...tx.index.writes({ revision: allocation.revision, batchId: allocation.batchId }),
      ...(checkpoint?.writes ?? []),
    ])
    // HEAD's native atomic publication follows in updateDocument: nothing above,
    // the checkpoint included, is history or read by anyone until it lands.
    return conversationMessageHeadWithCheckpoint(allocation.head, tx.head, operations.length, checkpoint?.ref ?? null)
  }

  /**
   * The checkpoint of the revision being committed: the committed state at
   * the locked HEAD, these operations applied exactly as a replay will apply
   * them (so a revision a replay would refuse is refused here, before any
   * write), then only the segments whose rows changed.
   */
  async function planCheckpoint(
    tx: ReturnType<typeof transaction>,
    allocation: ReturnType<ConversationMessageJournal["allocate"]>,
    operations: readonly ConversationMessageOperation[],
  ) {
    const context = checkpointContext(tx.journal)
    const state = await readConversationMessageState(context, tx.head)
    const rows = new Map(state.rows)
    operations.forEach((operation, ordinal) => applyConversationMessageOperation(rows, operation, allocation.pointerAt(ordinal)))
    const base = await conversationMessageCheckpointBase(context, tx.head, state.segments)
    return planConversationMessageCheckpoint(context, { revision: allocation.revision, batchId: allocation.batchId, rows, base })
  }

  /** Rows the selection names, read under the conversation HEAD lock. */
  async function withSelected<T>(selection: ConversationMessageSelection, reader: (messages: Message[]) => T | Promise<T>) {
    return headLedger.withLockedDocument({
      ...ledgerInput,
      reader: async (head) => {
        await assertDurableHead(head)
        const selected = await transaction(head).select(selection)
        return reader(selected.rows.map((row) => row.message))
      },
    })
  }

  /**
   * Every committed row of the conversation, in storage order. A listing that
   * already read this conversation's HEAD passes it, with the states it walks.
   */
  async function readAll(options: { head?: ConversationMessageHead | null; walking?: ReadonlySet<string> } = {}): Promise<Message[]> {
    const journal = createConversationMessageJournal(input)
    const head = options.head === undefined ? await journal.readHead() : options.head
    if (!head || head.revision === 0) return []
    const { rows } = await readConversationMessageState(checkpointContext(journal), head, options.walking)
    return [...rows.values()].map((row) => structuredClone(row.message))
  }

  /** The conversation's committed HEAD, validated, or null before its first commit. Reads no rows. */
  function readHead(): Promise<ConversationMessageHead | null> {
    return createConversationMessageJournal(input).readHead()
  }

  /**
   * Migration seed: an empty conversation receives the legacy rows as one
   * revision, planned exactly as an ordinary write of those rows: the storage
   * dedupe to its fixpoint and the uniqueness check by id and (runId, role).
   * A retry finds the same rows already committed, or refuses.
   */
  async function seed(messages: readonly Message[]) {
    return mutateConversationSearchIndex(input, async () => {
      await headLedger.updateDocument({
        ...ledgerInput,
        updater: async (head) => {
          await assertDurableHead(head)
          const tx = transaction(head)
          const plan = planConversationMessageMutation([], messages, input.normalizeConversationId)
          if (head.revision > 0) {
            const { rows } = await readConversationMessageState(checkpointContext(tx.journal), head)
            const committed = [...rows.values()].map((row) => row.message)
            if (!isDeepStrictEqual(committed, plan.result)) throw new Error("conversation_message_migration_target_mismatch")
            return head
          }
          if (plan.operations.length === 0) return head
          return commitPlan(tx, plan.operations, {})
        },
      })
      return { result: undefined, remove: [], put: messages }
    })
  }

  return { directory, storeId: input.storeId, update, withSelected, readAll, readHead, seed }
}

export type PlannedConversationMessageOperation =
  | { kind: "remove"; row: Row }
  | { kind: "put"; message: Message; at: ConversationMessagePointer | null; before: Row | null }

/**
 * Turns an updater's output for the selected rows into row operations. Rows it
 * returns in their existing relative order stay in place; anything else is
 * appended, exactly where the workspace ledger put a new or replacing copy.
 * The ledger's storage dedupe then runs over that sequence, as on every write.
 */
function planConversationMessageMutation(
  selected: readonly Row[],
  next: readonly Message[],
  normalizeConversationId: (value?: string | null) => string,
) {
  const inPlace: Array<{ selectedIndex: number; message: Message }> = []
  const appended: Message[] = []
  let cursor = 0
  for (const message of next) {
    let found = -1
    for (let index = cursor; index < selected.length; index += 1) {
      if (selected[index].message.id === message.id) { found = index; break }
    }
    if (found < 0) appended.push(message)
    else {
      inPlace.push({ selectedIndex: found, message })
      cursor = found + 1
    }
  }
  const survivors = planConversationMessageStorageDedupeToFixpoint(
    [...inPlace.map((entry) => entry.message), ...appended],
    normalizeConversationId,
  )
  const kept = new Map<number, Message>()
  const appendedSurvivors: Message[] = []
  for (const survivor of survivors) {
    if (survivor.sourceIndex < inPlace.length) kept.set(inPlace[survivor.sourceIndex].selectedIndex, survivor.message)
    else appendedSurvivors.push(survivor.message)
  }
  const ids = new Set<string>()
  const runs = new Set<string>()
  for (const survivor of survivors) {
    const run = survivor.message.runId ? conversationMessageRunKey(survivor.message.runId, survivor.message.role) : null
    if (ids.has(survivor.message.id) || (run && runs.has(run))) throw new Error("conversation_message_store_dedupe_incomplete")
    ids.add(survivor.message.id)
    if (run) runs.add(run)
  }
  const selectedById = new Map(selected.map((row) => [row.message.id, row]))
  const appendedIds = new Set(appendedSurvivors.map((message) => message.id))
  const operations: PlannedConversationMessageOperation[] = []
  selected.forEach((row, index) => {
    if (!kept.has(index) && !appendedIds.has(row.message.id)) operations.push({ kind: "remove", row })
  })
  for (const [index, message] of [...kept.entries()].sort((left, right) => left[0] - right[0])) {
    const row = selected[index]
    if (!isDeepStrictEqual(message, row.message)) operations.push({ kind: "put", message, at: row.order, before: row })
  }
  for (const message of appendedSurvivors) {
    operations.push({ kind: "put", message, at: null, before: selectedById.get(message.id) ?? null })
  }
  return { operations, result: survivors.map((survivor) => survivor.message) }
}

type ConversationMessageStoreGeneration = { workspaceRoot: string; workspaceId: string; storeId: string }

/** Every conversation with a published HEAD in one store generation: one HEAD read each. */
export async function listConversationMessageStoreHeads(input: ConversationMessageStoreGeneration) {
  const generation = conversationMessageStoreGenerationDirectory(input.storeId)
  let names: string[]
  try {
    names = await fs.readdir(/*turbopackIgnore: true*/ resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, generation))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return []
    throw error
  }
  const listed = await mapConversationMessageStoreBounded(names.filter(isConversationMessageStoreKey).sort(), 16, async (name) => {
    const headPath = resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, `${generation}/${name}/HEAD.json`)
    const raw = await readConversationMessageStoreJson(headPath)
    if (raw === null) return null
    const head = ConversationMessageHeadSchema.parse(raw)
    if (head.workspaceId !== input.workspaceId || conversationMessageStoreKey(head.conversationId) !== name) {
      throw new Error("conversation_message_store_directory_binding_mismatch")
    }
    return { conversationId: head.conversationId, head, headPath }
  })
  return listed.filter((entry) => entry !== null)
}

/** Names exactly the committed state of every listed conversation: equal versions, equal rows. */
function conversationMessageStoreVersion(listed: Awaited<ReturnType<typeof listConversationMessageStoreHeads>>) {
  return JSON.stringify(listed.map(({ conversationId, head }) => [conversationId, head.revision, head.batchId]))
}

/** A change token for the whole generation, from HEADs alone. */
export async function readConversationMessageStoreVersion(input: ConversationMessageStoreGeneration) {
  return conversationMessageStoreVersion(await listConversationMessageStoreHeads(input))
}

/** Every committed row of every conversation in one generation, reading each HEAD once, and their version. */
export async function readAllConversationMessageStoreRows(input: ConversationMessageStoreGeneration & ConversationMessageStoreDependencies) {
  const listed = await listConversationMessageStoreHeads(input)
  const walking = new Set(listed.map((entry) => entry.headPath))
  const messages: Message[] = []
  for (const { conversationId, head } of listed) {
    messages.push(...await createWorkspaceConversationMessageStore({ ...input, conversationId }).readAll({ head, walking }))
  }
  return { version: conversationMessageStoreVersion(listed), messages }
}
