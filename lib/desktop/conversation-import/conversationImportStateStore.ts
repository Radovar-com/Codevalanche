import { getEnvironment } from '../../config/environment.ts'
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"

import { z } from "zod"

import { writeFileAtomic } from "../../codevalanche/workspace/workspaceAtomicWrite.ts"
import { resolveCodevalancheDesktopSettingsPath } from "../codevalancheDesktopSettingsLoader.ts"
import { createConversationImportRecordSchemas } from "./conversationImportRecordSchemas.ts"
import {
  CONVERSATION_IMPORT_SOURCE_IDS,
  type ConversationImportRunSummary,
  type ConversationImportState,
} from "./conversationImportTypes.ts"

/**
 * Durable state for conversation imports. Lives NEXT TO the desktop settings
 * file so it follows the same per-install data directory on every platform.
 * The state is the dedupe authority: ledger messages can be evicted by
 * retention, and re-importing an evicted message would churn the ledger
 * forever — so "already imported" is decided here, never by re-reading the
 * ledger.
 */

const CONVERSATION_IMPORT_STATE_FILE = "conversation-imports.json"
const MAX_HISTORY_ENTRIES = 50
const MAX_TRACKED_EXTERNAL_IDS_PER_CONVERSATION = 800
const MUTATION_QUEUES_GLOBAL_KEY = "__codevalancheConversationImportMutationQueues__"

type ConversationImportMutationGlobal = typeof globalThis & {
  [MUTATION_QUEUES_GLOBAL_KEY]?: Map<string, Promise<void>>
}

function getConversationImportMutationQueues(): Map<string, Promise<void>> {
  const holder = globalThis as ConversationImportMutationGlobal
  holder[MUTATION_QUEUES_GLOBAL_KEY] ??= new Map()
  return holder[MUTATION_QUEUES_GLOBAL_KEY]
}

const {
  runSummary: ConversationImportRunSummarySchema,
  conversationRecord: ConversationImportConversationRecordSchema,
} = createConversationImportRecordSchemas(CONVERSATION_IMPORT_SOURCE_IDS)

const ConversationImportStateSchema = z.object({
  version: z.literal(1),
  autosync: z.object({ enabled: z.boolean(), updatedAt: z.string().nullable() }),
  sources: z.record(z.string(), z.object({ lastSyncAt: z.string().nullable() })),
  conversations: z.record(z.string(), ConversationImportConversationRecordSchema),
  workspaces: z.record(z.string(), z.string()),
  history: z.array(ConversationImportRunSummarySchema),
})

export function buildEmptyConversationImportState(): ConversationImportState {
  return {
    version: 1,
    autosync: { enabled: false, updatedAt: null },
    sources: {},
    conversations: {},
    workspaces: {},
    history: [],
  }
}

export function resolveConversationImportStatePath(
  env: NodeJS.ProcessEnv = getEnvironment(),
): string | null {
  const settingsPath = resolveCodevalancheDesktopSettingsPath(env)
  if (!settingsPath) return null
  return path.join(path.dirname(settingsPath), CONVERSATION_IMPORT_STATE_FILE)
}

/**
 * Serializes a complete read/materialize/write transaction for one state file.
 *
 * Atomic replacement protects readers from partial JSON, but it cannot merge
 * two writers that both loaded version N and later replace it with different
 * versions N+1. Imports also materialize workspace ledgers between the read and
 * the save, so the lock belongs around the whole mutation, not just the final
 * filesystem write. Keeping the queue on globalThis survives Next dev HMR.
 */
export async function withConversationImportStateMutation<T>(
  env: NodeJS.ProcessEnv,
  operation: () => Promise<T>,
): Promise<T> {
  const stateKey = resolveConversationImportStatePath(env) ?? "<no-state-path>"
  const queues = getConversationImportMutationQueues()
  const predecessor = queues.get(stateKey) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const queueTail = predecessor.then(() => current)
  queues.set(stateKey, queueTail)

  await predecessor
  try {
    return await operation()
  } finally {
    release()
    if (queues.get(stateKey) === queueTail) queues.delete(stateKey)
  }
}

export async function loadConversationImportState(
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<ConversationImportState> {
  const statePath = resolveConversationImportStatePath(env)
  if (!statePath) return buildEmptyConversationImportState()
  let raw: string
  try {
    raw = await readFile(statePath, "utf8")
  } catch (error) {
    // Only a missing file is an empty state. A file that exists but cannot be
    // read right now (a Windows sharing violation) read as empty would be
    // saved back over every record, and every import re-created as a duplicate.
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return buildEmptyConversationImportState()
    throw error
  }
  try {
    const parsed = ConversationImportStateSchema.parse(JSON.parse(raw))
    return parsed as ConversationImportState
  } catch {
    // A corrupt state file must not brick the feature: imports restart from
    // scratch and idempotent conversation ids keep re-runs from duplicating
    // conversations (messages may re-import; that is the recovery cost).
    return buildEmptyConversationImportState()
  }
}

export async function saveConversationImportState(
  state: ConversationImportState,
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<void> {
  const statePath = resolveConversationImportStatePath(env)
  if (!statePath) return
  const bounded: ConversationImportState = {
    ...state,
    history: state.history.slice(0, MAX_HISTORY_ENTRIES),
    conversations: Object.fromEntries(
      Object.entries(state.conversations).map(([key, record]) => [
        key,
        {
          ...record,
          importedExternalIds: record.importedExternalIds.slice(
            -MAX_TRACKED_EXTERNAL_IDS_PER_CONVERSATION,
          ),
        },
      ]),
    ),
  }
  await mkdir(path.dirname(statePath), { recursive: true })
  await writeFileAtomic(statePath, `${JSON.stringify(bounded, null, 2)}\n`)
}

export function recordConversationImportRun(
  state: ConversationImportState,
  run: ConversationImportRunSummary,
): ConversationImportState {
  return { ...state, history: [run, ...state.history].slice(0, MAX_HISTORY_ENTRIES) }
}
