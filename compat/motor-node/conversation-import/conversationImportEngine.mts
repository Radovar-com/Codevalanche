import { getEnvironment } from '../../../lib/config/environment.ts'
import { randomUUID } from "node:crypto"
import path from "node:path"

import {
  createWorkspaceConversation,
  listWorkspaceConversations,
} from "../../../lib/codevalanche/workspace/workspaceConversations.ts"
import {
  appendWorkspaceConversationMessages,
  CodevalancheConversationMessagesVersionConflict,
  listWorkspaceConversationMessages,
  openWorkspaceConversationMessagesVersioned,
  type CodevalancheWorkspaceConversationMessageInput,
} from "../../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createCodevalancheWorkspace, getCodevalancheWorkspace } from "../../../lib/codevalanche/workspace/workspaceStore.ts"
import {
  loadConversationImportState,
  recordConversationImportRun,
  saveConversationImportState,
  withConversationImportStateMutation,
} from "../../../lib/desktop/conversation-import/conversationImportStateStore.ts"
import {
  buildConversationImportConversationKey,
  buildConversationImportIdempotencyKey,
  buildConversationImportMessageId,
  buildExternalConversationTitleFromText,
  CONVERSATION_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
  CONVERSATION_IMPORT_SOURCE_LABELS,
  isConversationImportMessageId,
  type ConversationImportConversationRecord,
  type ConversationImportProvenance,
  type ConversationImportRunMode,
  type ConversationImportRunSummary,
  type ConversationImportSourceAdapter,
  type ConversationImportSourceId,
  type ConversationImportState,
  type ConversationImportSyncResult,
  type ExternalConversation,
  type ExternalConversationMessage,
} from "../../../lib/desktop/conversation-import/conversationImportTypes.ts"

/**
 * Materializes external conversations into the NATIVE workspace ledgers so an
 * imported conversation is a first-class Codevalanche conversation: it appears in
 * the sidebar, its history feeds the agent context builder, and continuing it
 * runs through normal model routing (any Codevalanche model, local or cloud —
 * summaries are created with `modelId: null`, i.e. Auto).
 *
 * Idempotency: conversation ids derive from a stable idempotency key, message
 * ids from stable per-source external ids, and the state store is the dedupe
 * authority (see conversationImportStateStore.ts). Running an import twice is
 * a no-op; sync runs are incremental.
 *
 * Sharding: one workspace per (source app × project dir). This keeps the
 * per-workspace bounded message ledger healthy and groups imports cleanly in
 * the sidebar. Imported workspaces use managed (empty) root dirs — imports
 * never gain read access to the original project directory; that remains an
 * explicit per-workspace user decision.
 */

/** Overlap window so a sync never misses writes racing the previous scan. */
const SYNC_RESCAN_OVERLAP_MS = 60_000
const APPEND_CHUNK_SIZE = 20

export type ConversationImportMaterializationOutcome = {
  conversationsImported: number
  conversationsUpdated: number
  messagesImported: number
  /** Diverged mirrors left untouched; the user resolves them per conversation. */
  conversationsForked: number
  errors: string[]
}

export async function materializeExternalConversations(input: {
  state: ConversationImportState
  conversations: ExternalConversation[]
}): Promise<ConversationImportMaterializationOutcome> {
  const outcome: ConversationImportMaterializationOutcome = {
    conversationsImported: 0,
    conversationsUpdated: 0,
    messagesImported: 0,
    conversationsForked: 0,
    errors: [],
  }

  // Adapters return newest-first for display, but the ledger evicts its
  // OLDEST entries when a workspace passes the message bound — so bulk
  // imports must land oldest-first, keeping eviction pointed at the oldest
  // content instead of the conversations the user most wants to continue.
  const ordered = [...input.conversations].sort((left, right) =>
    (Date.parse(left.updatedAt ?? "") || 0) - (Date.parse(right.updatedAt ?? "") || 0))

  // Resolve old title-based ChatGPT identities before writing any ledger row.
  // A legacy merged record cannot safely be assigned to two source trees.
  const adoptions = await resolveLegacyExportAdoptions(input.state, ordered)
  for (const conversation of ordered) {
    if (conversation.messages.length === 0) continue
    try {
      await materializeOneConversation(input.state, conversation, outcome, adoptions.get(conversation))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      outcome.errors.push(
        `${conversation.sourceId}:${conversation.externalId}: ${message}`,
      )
    }
  }

  return outcome
}

async function resolveLegacyExportAdoptions(
  state: ConversationImportState,
  conversations: ExternalConversation[],
): Promise<Map<ExternalConversation, string>> {
  const adoptions = new Map<ExternalConversation, string>()
  const claimed = new Map<string, string>()
  const legacyRecords = Object.entries(state.conversations).filter(([, record]) =>
    record.sourceId === "chatgpt-export" && record.identityVersion !== 2 && /^[0-9a-f]{40}$/.test(record.externalId))
  for (const conversation of conversations) {
    if (!conversation.legacyExternalId || conversation.sourceId !== "chatgpt-export") continue
    const key = buildConversationImportConversationKey(conversation.sourceId, conversation.externalId)
    if (state.conversations[key]) continue
    if (Object.values(state.conversations).some(record => record.sourceId === "chatgpt-export"
      && record.identityVersion === 2
      && conversation.messages.some(message => record.importedExternalIds.includes(message.externalId)))) {
      throw new Error("ChatGPT source tree identity changed; existing conversations were left unchanged. Re-import an export retaining the original tree anchors.")
    }
    const candidates: string[] = []
    for (const [oldKey, record] of legacyRecords) {
      const shared = conversation.messages.filter(message => record.importedExternalIds.includes(message.externalId))
      if (shared.length === 0) continue
      const stored = await listWorkspaceConversationMessages({ workspaceId: record.workspaceId, conversationId: record.conversationId })
      const matches = shared.some(message => stored.some(row => row.id === buildConversationImportMessageId(
        record.sourceId, record.externalId, message.externalId, record.generation ?? 1, 1,
      ) && row.body === message.text && row.role === message.role))
      if (matches) {
        const treeIds = new Set(conversation.identityMessageIds ?? conversation.messages.map(message => message.externalId))
        if (record.importedExternalIds.some(id => !treeIds.has(id))) {
          throw new Error("ChatGPT legacy conversation contains multiple source trees or this export is incomplete; existing conversations were left unchanged.")
        }
        candidates.push(oldKey)
      }
      else {
        throw new Error("ChatGPT legacy identity is ambiguous; existing conversations were left unchanged.")
      }
    }
    if (candidates.length > 1) throw new Error("Multiple legacy ChatGPT conversations match this export; existing conversations were left unchanged.")
    const oldKey = candidates[0]
    if (!oldKey) continue
    const previous = claimed.get(oldKey)
    if (previous && previous !== conversation.externalId) {
      throw new Error("A legacy ChatGPT conversation contains multiple source trees; existing conversations were left unchanged.")
    }
    claimed.set(oldKey, conversation.externalId)
    adoptions.set(conversation, oldKey)
  }
  const unresolved = legacyRecords.some(([key]) => !claimed.has(key))
  if (unresolved && conversations.some(conversation => conversation.legacyExternalId
    && !state.conversations[buildConversationImportConversationKey(conversation.sourceId, conversation.externalId)]
    && !adoptions.has(conversation))) {
    throw new Error("ChatGPT export has unresolved legacy identities; re-import the original full export before importing new no-ID conversations.")
  }
  return adoptions
}

function assertExclusiveImportMirror(state: ConversationImportState, record: ConversationImportConversationRecord): void {
  if (Object.values(state.conversations).some(other => other !== record
    && other.workspaceId === record.workspaceId && other.conversationId === record.conversationId)) {
    throw new Error("Cannot append to a shared legacy import mirror; existing conversations were left unchanged.")
  }
}

async function materializeOneConversation(
  state: ConversationImportState,
  conversation: ExternalConversation,
  outcome: ConversationImportMaterializationOutcome,
  legacyKey?: string,
) {
  const key = buildConversationImportConversationKey(
    conversation.sourceId,
    conversation.externalId,
  )
  const existingRecord = state.conversations[key] ?? (legacyKey ? state.conversations[legacyKey] : undefined)
  const identityVersion = legacyKey ? 2 : existingRecord ? existingRecord.identityVersion ?? 1 : 2
  const generation = existingRecord?.generation ?? 1

  const workspaceId = existingRecord?.workspaceId
    ?? await resolveImportWorkspaceId(state, conversation)

  if (existingRecord) {
    // The user deleted this mirror. Deleting is an instruction, not a glitch:
    // re-creating it through the idempotency key would resurrect a row that
    // stays invisible (deletedAt survives) and silently swallow every later
    // upstream message.
    const liveMirror = await findLiveConversation(workspaceId, existingRecord.conversationId)
    if (!liveMirror) return
  }

  const pending = selectPendingUpstreamMessages(conversation, existingRecord?.importedExternalIds)

  if (existingRecord && pending.length > 0) {
    assertExclusiveImportMirror(state, existingRecord)
    // Divergence: the user continued this conversation inside Codevalanche. Merging
    // upstream turns here would splice two different threads into one
    // transcript (the ledger orders by createdAt) and hand the agent a context
    // that never existed. So upstream moves to a NEW conversation and the
    // claimed one is left untouched — the same fork the per-conversation
    // action performs, which is why that action is a "run it now", not a
    // different behavior.
    const diverged = await conversationHasLocalMessages({
      workspaceId,
      conversationId: existingRecord.conversationId,
    })
    if (diverged) {
      const fork = await forkUpstreamMirror({
        state,
        key,
        record: existingRecord,
        upstream: conversation,
      })
      if (legacyKey && legacyKey !== key) delete state.conversations[legacyKey]
      outcome.conversationsForked += 1
      outcome.messagesImported += fork.appendedExternalIds.length
      return
    }
  }

  const title = resolveImportedConversationTitle(conversation)

  // Idempotent: a stable key returns the already-persisted conversation on
  // re-runs, so a re-import never creates a duplicate sidebar row.
  const persisted = existingRecord ? { id: existingRecord.conversationId } : await createWorkspaceConversation({
    workspaceId,
    title,
    idempotencyKey: buildConversationImportIdempotencyKey(
      conversation.sourceId,
      conversation.externalId,
      generation,
      identityVersion,
    ),
  })

  const { appendedExternalIds, diverged } = await appendUpstreamMessages({
    workspaceId,
    conversationId: persisted.id,
    conversation,
    generation,
    identityVersion,
    messages: pending,
  })
  if (diverged && existingRecord) {
    const fork = await forkUpstreamMirror({ state, key, record: existingRecord, upstream: conversation })
    if (legacyKey && legacyKey !== key) delete state.conversations[legacyKey]
    outcome.conversationsForked += 1
    outcome.messagesImported += fork.appendedExternalIds.length
    return
  }

  state.conversations[key] = {
    ...(existingRecord ?? {}),
    sourceId: conversation.sourceId,
    externalId: conversation.externalId,
    workspaceId,
    conversationId: persisted.id,
    projectDir: conversation.projectDir,
    sourcePath: conversation.sourcePath ?? existingRecord?.sourcePath ?? null,
    generation,
    ...(identityVersion === 2 ? { identityVersion: 2 as const } : {}),
    importedExternalIds: [
      ...(existingRecord?.importedExternalIds ?? []),
      ...appendedExternalIds,
    ],
    updatedAt: new Date().toISOString(),
  }

  if (legacyKey && legacyKey !== key) delete state.conversations[legacyKey]

  if (!existingRecord) {
    outcome.conversationsImported += 1
  } else if (appendedExternalIds.length > 0) {
    outcome.conversationsUpdated += 1
  }
  outcome.messagesImported += appendedExternalIds.length
}

function resolveImportedConversationTitle(conversation: ExternalConversation): string {
  return conversation.title.trim()
    || buildExternalConversationTitleFromText(
      conversation.messages.find((message) => message.role === "user")?.text ?? "",
    )
    || "Imported conversation"
}

/** Upstream messages this mirror has not materialized yet, oldest first. */
function selectPendingUpstreamMessages(
  conversation: ExternalConversation,
  importedExternalIds: readonly string[] | undefined,
): ExternalConversationMessage[] {
  const alreadyImported = new Set(importedExternalIds ?? [])
  return conversation.messages
    .slice(-CONVERSATION_IMPORT_MAX_MESSAGES_PER_CONVERSATION)
    .filter((message) => message.text.trim().length > 0)
    .filter((message) => !alreadyImported.has(message.externalId))
}

async function appendUpstreamMessages(input: {
  workspaceId: string
  conversationId: string
  conversation: ExternalConversation
  generation: number
  identityVersion?: 1 | 2
  messages: readonly ExternalConversationMessage[]
}): Promise<{ appendedExternalIds: string[]; diverged: boolean }> {
  let appendedExternalIds: string[] = []
  for (let index = 0; index < input.messages.length; index += APPEND_CHUNK_SIZE) {
    const chunk = input.messages.slice(index, index + APPEND_CHUNK_SIZE)
    const ledgerMessages: CodevalancheWorkspaceConversationMessageInput[] = chunk.map((message) => ({
      id: buildConversationImportMessageId(
        input.conversation.sourceId,
        input.conversation.externalId,
        message.externalId,
        input.generation,
        input.identityVersion,
      ),
      conversationId: input.conversationId,
      role: message.role,
      title: message.role === "user"
        ? buildExternalConversationTitleFromText(message.text) || "You"
        : "Assistant turn",
      body: message.text,
      createdAt: message.createdAt,
      modelId: message.model ?? "",
    }))
    if (!await appendWhilePristine({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      messages: ledgerMessages,
    })) return { appendedExternalIds, diverged: true }
    appendedExternalIds = appendedExternalIds.concat(
      chunk.map((message) => message.externalId),
    )
  }
  return { appendedExternalIds, diverged: false }
}

/**
 * One chunk, on the condition that the conversation is still a pristine mirror.
 * The decision and the write name the same version, so a local message landing
 * between them is seen on the reread instead of being merged with upstream.
 * False: the conversation was claimed and nothing was written.
 */
async function appendWhilePristine(input: {
  workspaceId: string
  conversationId: string
  messages: CodevalancheWorkspaceConversationMessageInput[]
}): Promise<boolean> {
  for (;;) {
    const opened = await openWorkspaceConversationMessagesVersioned(input)
    if ((await opened.read()).some((message) => !isConversationImportMessageId(message.id))) return false
    try {
      await appendWorkspaceConversationMessages({ ...input, expectedVersion: opened.version })
      return true
    } catch (error) {
      if (!(error instanceof CodevalancheConversationMessagesVersionConflict)) throw error
    }
  }
}

/**
 * True once anything in this conversation was authored inside Codevalanche. Import
 * message ids are server-stamped with a reserved prefix, so a conversation that
 * still consists purely of them is a pristine mirror; anything else means the
 * user (or an agent run) has taken it over.
 */
export async function conversationHasLocalMessages(input: {
  workspaceId: string
  conversationId: string
}): Promise<boolean> {
  const messages = await listWorkspaceConversationMessages({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
  })
  return messages.some((message) => !isConversationImportMessageId(message.id))
}

async function findLiveConversation(workspaceId: string, conversationId: string) {
  // An unreadable index does not prove deletion. Let the materialization report
  // the failure so this source's checkpoint remains eligible for a retry.
  const conversations = await listWorkspaceConversations({ workspaceId, archived: "include" })
  return conversations.find((conversation) => conversation.id === conversationId) ?? null
}

async function resolveImportWorkspaceId(
  state: ConversationImportState,
  conversation: ExternalConversation,
): Promise<string> {
  const workspaceKey = buildImportWorkspaceKey(conversation.sourceId, conversation.projectDir)
  const mappedId = state.workspaces[workspaceKey]
  if (mappedId) {
    try {
      await getCodevalancheWorkspace(mappedId)
      return mappedId
    } catch {
      // Mapped workspace was deleted by the user — fall through and recreate.
      delete state.workspaces[workspaceKey]
    }
  }

  const label = CONVERSATION_IMPORT_SOURCE_LABELS[conversation.sourceId]
  const suffix = conversation.projectDir
    ? path.basename(conversation.projectDir) || "General"
    : "General"
  const name = `${label} — ${suffix}`.slice(0, 120)
  const workspace = await createCodevalancheWorkspace({
    name,
    templateId: "general_code_project",
  })
  state.workspaces[workspaceKey] = workspace.id
  return workspace.id
}

export function buildImportWorkspaceKey(
  sourceId: ConversationImportSourceId,
  projectDir: string | null,
): string {
  const normalized = projectDir
    ? projectDir.replace(/[\\/]+$/, "").toLowerCase()
    : "general"
  return `${sourceId}:${normalized}`
}

export async function runConversationImport(input: {
  adapters: ConversationImportSourceAdapter[]
  sourceId?: ConversationImportSourceId
  mode: ConversationImportRunMode
  env?: NodeJS.ProcessEnv
}): Promise<ConversationImportRunSummary[]> {
  const env = input.env ?? getEnvironment()
  return withConversationImportStateMutation(env, async () => {
  const adapters = input.adapters.filter(
    (adapter) => !input.sourceId || adapter.sourceId === input.sourceId,
  )

  let state = await loadConversationImportState(env)
  const runs: ConversationImportRunSummary[] = []

  for (const adapter of adapters) {
    const startedAt = new Date().toISOString()
    let run: ConversationImportRunSummary
    try {
      const detection = await adapter.detect(env)
      if (!detection.installed || !detection.available) {
        // Skip silently on "import everything" sweeps; report when the user
        // asked for THIS source explicitly.
        if (!input.sourceId) continue
        run = buildRunSummary(adapter.sourceId, input.mode, startedAt, {
          conversationsImported: 0,
          conversationsUpdated: 0,
          messagesImported: 0,
          conversationsForked: 0,
          errors: [
            detection.unavailableReason
              ?? (detection.installed ? "Source unavailable." : "Not detected on this PC."),
          ],
        })
        state = recordConversationImportRun(state, run)
        runs.push(run)
        continue
      }

      // Incremental for EVERY run after the first: source stores reach tens of
      // GB (measured: ~20 GB of Codex rollouts), so only the first import pays
      // the full scan; manual re-runs and autosync both rescan changed files.
      const lastSyncAt = state.sources[adapter.sourceId]?.lastSyncAt ?? null
      const sinceMs = lastSyncAt
        ? Math.max(0, Date.parse(lastSyncAt) - SYNC_RESCAN_OVERLAP_MS)
        : undefined
      const conversations = await adapter.listConversations({ sinceMs, env })
      const materialization = await materializeExternalConversations({
        state,
        conversations,
      })
      // Failed conversations may have unchanged files older than the overlap
      // window. Keep the last successful cursor so a retry can still find them.
      if (materialization.errors.length === 0) {
        state.sources[adapter.sourceId] = { lastSyncAt: startedAt }
      }
      run = buildRunSummary(adapter.sourceId, input.mode, startedAt, materialization)
    } catch (error) {
      run = buildRunSummary(adapter.sourceId, input.mode, startedAt, {
        conversationsImported: 0,
        conversationsUpdated: 0,
        messagesImported: 0,
        conversationsForked: 0,
        errors: [error instanceof Error ? error.message : String(error)],
      })
    }
    state = recordConversationImportRun(state, run)
    runs.push(run)
  }

  await saveConversationImportState(state, env)
  return runs
  })
}

export async function importExternalConversationsFromFileSource(input: {
  sourceId: ConversationImportSourceId
  conversations: ExternalConversation[]
  mode: ConversationImportRunMode
  env?: NodeJS.ProcessEnv
}): Promise<ConversationImportRunSummary> {
  const env = input.env ?? getEnvironment()
  return withConversationImportStateMutation(env, async () => {
  const startedAt = new Date().toISOString()
  let state = await loadConversationImportState(env)
  const materialization = await materializeExternalConversations({
    state,
    conversations: input.conversations,
  })
  const run = buildRunSummary(input.sourceId, input.mode, startedAt, materialization)
  state = recordConversationImportRun(state, run)
  await saveConversationImportState(state, env)
  return run
  })
}

/**
 * Import provenance for ONE conversation: is it a mirror of an upstream
 * conversation, does it still follow upstream, and has the user claimed it.
 * Reads the state store (cheap) and the conversation's own messages; it never
 * touches the source app.
 */
export async function resolveConversationImportProvenance(input: {
  workspaceId: string
  conversationId: string
  adapters?: ConversationImportSourceAdapter[]
  /**
   * Read the source app too (ONE file) and report how many upstream turns are
   * not materialized yet. Off by default: the header chip asks on every
   * conversation switch and must stay disk-free.
   */
  checkUpstream?: boolean
  env?: NodeJS.ProcessEnv
}): Promise<ConversationImportProvenance | null> {
  const env = input.env ?? getEnvironment()
  const state = await loadConversationImportState(env)
  const match = findConversationImportRecord(state, input.workspaceId, input.conversationId)
  if (!match) return null

  const { record, tracking } = match
  const adapters = input.adapters ?? []
  const adapter = adapters.find((entry) => entry.sourceId === record.sourceId)
  const hasLocalMessages = await conversationHasLocalMessages({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
  })

  // Read-only peek: it never writes state, so an answer that races a sync is
  // stale at worst, never wrong about what is already here.
  let pendingUpstreamMessageCount = 0
  if (tracking && input.checkUpstream && adapter?.findConversationById) {
    try {
      const upstream = await adapter.findConversationById({
        externalId: record.externalId,
        sourcePath: record.sourcePath ?? null,
        env,
      })
      pendingUpstreamMessageCount = upstream
        ? selectPendingUpstreamMessages(upstream, record.importedExternalIds).length
        : 0
    } catch {
      // The source app is the unreliable part here; a failed peek reports 0
      // rather than inventing a number the menu would show as fact.
      pendingUpstreamMessageCount = 0
    }
  }

  return {
    sourceId: record.sourceId,
    sourceLabel: CONVERSATION_IMPORT_SOURCE_LABELS[record.sourceId],
    externalId: record.externalId,
    workspaceId: record.workspaceId,
    conversationId: input.conversationId,
    tracking,
    generation: record.generation ?? 1,
    hasLocalMessages,
    pendingUpstreamMessageCount,
    lastSyncAt: state.sources[record.sourceId]?.lastSyncAt ?? null,
    trackingConversationId: record.conversationId,
    supportsForceSync: tracking && typeof adapter?.findConversationById === "function",
  }
}

function findConversationImportRecord(
  state: ConversationImportState,
  workspaceId: string,
  conversationId: string,
): { record: ConversationImportState["conversations"][string]; tracking: boolean } | null {
  for (const record of Object.values(state.conversations)) {
    if (record.workspaceId !== workspaceId) continue
    if (record.conversationId === conversationId) return { record, tracking: true }
    if (record.releasedConversationIds?.includes(conversationId)) {
      return { record, tracking: false }
    }
  }
  return null
}

/**
 * The per-conversation "Sync from <app>" action.
 *
 * Three outcomes, and the difference between them is the whole point:
 *
 * - the mirror is untouched  → fast-forward: new upstream turns append in place;
 * - the user wrote in it     → FORK: the local conversation is left exactly as
 *   it is (its transcript, its runs, its receipts, the context the agent built)
 *   and upstream continues in a NEW conversation which becomes the mirror;
 * - nothing new upstream     → no writes at all.
 *
 * Merging upstream into a claimed conversation is never an option: the ledger
 * orders by createdAt, so a merge would interleave two divergent threads and
 * hand the agent a transcript that never happened. Codevalanche also cannot push its
 * own turns back into the source app, so the local branch is authoritative for
 * the user and the fork is authoritative for upstream.
 */
export async function forceSyncImportedConversation(input: {
  workspaceId: string
  conversationId: string
  adapters: ConversationImportSourceAdapter[]
  env?: NodeJS.ProcessEnv
}): Promise<ConversationImportSyncResult> {
  const env = input.env ?? getEnvironment()
  return withConversationImportStateMutation(env, async () => {
  let state = await loadConversationImportState(env)
  const match = findConversationImportRecord(state, input.workspaceId, input.conversationId)

  if (!match) {
    return buildSyncResult("not_imported", input.conversationId, {
      error: "This conversation was not imported from another app.",
    })
  }
  const { record, tracking } = match
  if (!tracking) {
    return buildSyncResult("released", record.conversationId, {
      error: "This copy keeps your changes and no longer follows the source app.",
    })
  }

  const adapter = input.adapters.find((entry) => entry.sourceId === record.sourceId)
  if (!adapter?.findConversationById) {
    return buildSyncResult("source_unavailable", record.conversationId, {
      error: record.sourceId === "chatgpt-export"
        ? "Re-import the ChatGPT export file from Settings → Import."
        : "This source cannot re-read a single conversation on this machine.",
    })
  }

  const upstream = await adapter.findConversationById({
    externalId: record.externalId,
    sourcePath: record.sourcePath ?? null,
    env,
  })
  if (!upstream) {
    return buildSyncResult("source_unavailable", record.conversationId, {
      error: `This conversation no longer exists in ${CONVERSATION_IMPORT_SOURCE_LABELS[record.sourceId]}.`,
    })
  }

  const key = buildConversationImportConversationKey(record.sourceId, record.externalId)
  const pending = selectPendingUpstreamMessages(upstream, record.importedExternalIds)
  const generation = record.generation ?? 1

  if (pending.length === 0) {
    state.conversations[key] = {
      ...record,
      sourcePath: upstream.sourcePath ?? record.sourcePath ?? null,
    }
    await saveConversationImportState(state, env)
    return buildSyncResult("up_to_date", record.conversationId, {})
  }

  assertExclusiveImportMirror(state, record)
  const diverged = await conversationHasLocalMessages({
    workspaceId: record.workspaceId,
    conversationId: record.conversationId,
  })

  const fastForward = diverged ? null : await appendUpstreamMessages({
    workspaceId: record.workspaceId,
    conversationId: record.conversationId,
    conversation: upstream,
    generation,
    identityVersion: record.identityVersion ?? 1,
    messages: pending,
  })
  if (fastForward && !fastForward.diverged) {
    const appended = fastForward.appendedExternalIds
    state.conversations[key] = {
      ...record,
      sourcePath: upstream.sourcePath ?? record.sourcePath ?? null,
      importedExternalIds: [...record.importedExternalIds, ...appended],
      updatedAt: new Date().toISOString(),
    }
    const runState = recordConversationImportRun(state, buildRunSummary(
      record.sourceId,
      "manual",
      new Date().toISOString(),
      {
        conversationsImported: 0,
        conversationsUpdated: 1,
        messagesImported: appended.length,
        conversationsForked: 0,
        errors: [],
      },
    ))
    await saveConversationImportState(runState, env)
    return buildSyncResult("fast_forwarded", record.conversationId, {
      messagesImported: appended.length,
    })
  }

  const fork = await forkUpstreamMirror({ state, key, record, upstream })
  state = recordConversationImportRun(state, buildRunSummary(
    record.sourceId,
    "manual",
    new Date().toISOString(),
    {
      conversationsImported: 0,
      conversationsUpdated: 0,
      messagesImported: fork.appendedExternalIds.length,
      conversationsForked: 1,
      errors: [],
    },
  ))
  await saveConversationImportState(state, env)

  return buildSyncResult("forked", fork.conversationId, {
    messagesImported: fork.appendedExternalIds.length,
    forkedConversationId: fork.conversationId,
    forkedTitle: fork.title,
  })
  })
}

/**
 * Moves upstream onto a NEW conversation and releases the claimed one.
 *
 * This is the single implementation both sync paths use: the background run
 * calls it the moment it sees divergence, and the per-conversation action calls
 * it on demand. Same behavior, different trigger — the action only skips the
 * wait, it never does something the background sync would not have done.
 *
 * The claimed conversation is never read, written, renamed or moved here; it
 * simply stops being the mirror.
 */
async function forkUpstreamMirror(input: {
  state: ConversationImportState
  key: string
  record: ConversationImportConversationRecord
  upstream: ExternalConversation
}): Promise<{ conversationId: string; title: string; appendedExternalIds: string[] }> {
  const { state, key, record, upstream } = input
  const nextGeneration = (record.generation ?? 1) + 1
  const fork = await createWorkspaceConversation({
    workspaceId: record.workspaceId,
    title: buildForkedMirrorTitle(upstream, new Date()),
    idempotencyKey: buildConversationImportIdempotencyKey(
      record.sourceId,
      upstream.externalId,
      nextGeneration,
    ),
    forkedFromConversationId: record.conversationId,
    forkedAt: new Date().toISOString(),
  })

  // The fork carries the whole upstream tail, not just the delta, so it is a
  // continuable conversation on its own rather than a dangling fragment.
  const { appendedExternalIds } = await appendUpstreamMessages({
    workspaceId: record.workspaceId,
    conversationId: fork.id,
    conversation: upstream,
    generation: nextGeneration,
    messages: selectPendingUpstreamMessages(upstream, []),
  })

  state.conversations[key] = {
    ...record,
    conversationId: fork.id,
    externalId: upstream.externalId,
    sourcePath: upstream.sourcePath ?? record.sourcePath ?? null,
    generation: nextGeneration,
    identityVersion: 2,
    importedExternalIds: appendedExternalIds,
    releasedConversationIds: [
      ...(record.releasedConversationIds ?? []),
      record.conversationId,
    ],
    updatedAt: new Date().toISOString(),
  }

  return { conversationId: fork.id, title: fork.title, appendedExternalIds }
}

function buildForkedMirrorTitle(upstream: ExternalConversation, now: Date): string {
  const base = resolveImportedConversationTitle(upstream)
  const stamp = now.toISOString().slice(0, 10)
  return `${base} (synced ${stamp})`.slice(0, 120)
}

function buildSyncResult(
  outcome: ConversationImportSyncResult["outcome"],
  trackingConversationId: string,
  overrides: Partial<Omit<ConversationImportSyncResult, "outcome" | "trackingConversationId">>,
): ConversationImportSyncResult {
  return {
    outcome,
    trackingConversationId,
    messagesImported: overrides.messagesImported ?? 0,
    forkedConversationId: overrides.forkedConversationId ?? null,
    forkedTitle: overrides.forkedTitle ?? null,
    error: overrides.error ?? null,
  }
}

function buildRunSummary(
  sourceId: ConversationImportSourceId,
  mode: ConversationImportRunMode,
  startedAt: string,
  outcome: ConversationImportMaterializationOutcome,
): ConversationImportRunSummary {
  const extraErrors = outcome.errors.length - 1
  return {
    id: `cir_${randomUUID()}`,
    sourceId,
    mode,
    startedAt,
    finishedAt: new Date().toISOString(),
    conversationsImported: outcome.conversationsImported,
    conversationsUpdated: outcome.conversationsUpdated,
    messagesImported: outcome.messagesImported,
    conversationsForked: outcome.conversationsForked,
    error: outcome.errors.length === 0
      ? null
      : extraErrors > 0
        ? `${outcome.errors[0]} (+${extraErrors} more)`
        : outcome.errors[0],
  }
}
