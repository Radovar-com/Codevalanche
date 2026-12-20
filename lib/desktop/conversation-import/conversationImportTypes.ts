import { getEnvironment } from '../../config/environment.ts'
import { truncateCodevalancheText } from "../../codevalanche/text/codevalancheTextBoundary.ts"
import { createHash } from "node:crypto"
import type { z } from "zod"
import type { ImportSourceDetection } from "../../generated/contracts/import-source/index.ts"
import type { createConversationImportRecordSchemas } from "./conversationImportRecordSchemas.ts"

/**
 * Conversation import: bring chat history from other locally-installed AI apps
 * (Claude Code, Codex/ChatGPT Desktop, Cursor) and from ChatGPT account
 * exports into Codevalanche workspaces, so a conversation started elsewhere can be
 * continued in Codevalanche.
 *
 * Everything here is local-first: adapters only READ files the user's own
 * machine already contains, and materialized conversations live in the normal
 * per-workspace ledgers. No source file is ever written.
 */

export type ConversationImportSourceId =
  | "claude-code"
  | "codex"
  | "cursor"
  | "chatgpt-export"
  | "zcode"

export const CONVERSATION_IMPORT_SOURCE_IDS: readonly ConversationImportSourceId[] = [
  "claude-code",
  "codex",
  "cursor",
  "chatgpt-export",
  "zcode",
]

export type ExternalConversationMessage = {
  role: "user" | "assistant"
  /** Normalized plain text. Adapters must drop empty / tool-only / meta rows. */
  text: string
  /** ISO datetime. Adapters must always supply one (fall back to file mtime). */
  createdAt: string
  /**
   * Stable id for this message WITHIN its conversation (uuid when the source
   * has one, otherwise an index-derived id). Drives incremental-sync dedupe.
   */
  externalId: string
  model?: string | null
}

export type ExternalConversation = {
  sourceId: ConversationImportSourceId
  /** Session id / composer id / export conversation id — stable across rescans. */
  externalId: string
  /** Previous title-derived fallback, supplied only for no-ID ChatGPT exports. */
  legacyExternalId?: string
  /** All message IDs in a no-ID export tree, including unselected branches. */
  identityMessageIds?: string[]
  /** Best-effort title; adapters fall back to the first user text (bounded). */
  title: string
  /** Project directory (cwd) the conversation belongs to, when the source knows it. */
  projectDir: string | null
  createdAt: string | null
  updatedAt: string | null
  /** Chronological. May be empty; the engine skips empty conversations. */
  messages: ExternalConversationMessage[]
  /**
   * Backing file (or database) this conversation was parsed from. Persisted at
   * import time so a per-conversation force sync re-reads ONE file instead of
   * rescanning a store that reaches tens of GB.
   */
  sourcePath?: string | null
}

export type ConversationImportScanOptions = {
  /**
   * Only return conversations whose backing storage changed at/after this
   * epoch-ms stamp. Adapters may over-return (false positives are dedeuped by
   * the engine); they must never under-return.
   */
  sinceMs?: number
  env?: NodeJS.ProcessEnv
}

export type ConversationImportSourceAdapter = {
  sourceId: ConversationImportSourceId
  label: string
  detect(env?: NodeJS.ProcessEnv): Promise<ImportSourceDetection & { sourceId: ConversationImportSourceId }>
  listConversations(options?: ConversationImportScanOptions): Promise<ExternalConversation[]>
  /**
   * Directories/files whose change means "new conversation data" — the sync
   * watcher subscribes to these. Empty for manual-file sources.
   */
  watchPaths(env?: NodeJS.ProcessEnv): string[]
  /**
   * Re-reads ONE conversation by its source id. Powers the per-conversation
   * "Sync from <app>" action, which must not pay for a full-store scan.
   * `sourcePath` is the hint persisted at import time; adapters fall back to
   * locating the conversation themselves when it is absent or stale, and
   * return null when the conversation no longer exists upstream.
   */
  findConversationById?(input: {
    externalId: string
    sourcePath?: string | null
    env?: NodeJS.ProcessEnv
  }): Promise<ExternalConversation | null>
}

/** File-based sources (ChatGPT account export) parse a user-picked file instead of scanning. */
export type ConversationImportFileAdapter = ConversationImportSourceAdapter & {
  listConversationsFromFile(filePath: string): Promise<ExternalConversation[]>
}

export type ConversationImportRunMode = "manual" | "autosync"

type ImportRecordSchemas = ReturnType<typeof createConversationImportRecordSchemas<ConversationImportSourceId>>

export type ConversationImportRunSummary = z.infer<ImportRecordSchemas["runSummary"]>

export type ConversationImportConversationRecord = z.infer<ImportRecordSchemas["conversationRecord"]>

export type ConversationImportState = {
  version: 1
  autosync: { enabled: boolean; updatedAt: string | null }
  sources: Partial<Record<ConversationImportSourceId, { lastSyncAt: string | null }>>
  /** Key: `${sourceId}:${externalId}` */
  conversations: Record<string, ConversationImportConversationRecord>
  /** Key: `${sourceId}:${projectDirKey}` → workspaceId that hosts the group. */
  workspaces: Record<string, string>
  /** Bounded (most recent first). */
  history: ConversationImportRunSummary[]
}

export const CONVERSATION_IMPORT_SOURCE_LABELS: Record<ConversationImportSourceId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex / ChatGPT Desktop",
  cursor: "Cursor",
  "chatgpt-export": "ChatGPT export",
  zcode: "ZCode",
}

/** Most-recent messages materialized per conversation into the live ledger. */
export const CONVERSATION_IMPORT_MAX_MESSAGES_PER_CONVERSATION = 100

/**
 * Session files above this size are skipped by the JSONL adapters: whole-file
 * reads above V8's string ceiling (~512 MB) throw, and rollouts that large are
 * tool-output dumps, not conversations (measured on the reference system:
 * 95 Codex files over 50 MB, the largest 582 MB). Env-overridable knob.
 */
const CONVERSATION_IMPORT_DEFAULT_MAX_SESSION_FILE_BYTES = 64 * 1024 * 1024

export function resolveConversationImportMaxSessionFileBytes(
  env: NodeJS.ProcessEnv = getEnvironment(),
): number {
  const parsed = Number.parseInt(env.CODEVALANCHE_IMPORT_MAX_SESSION_FILE_BYTES ?? "", 10)
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : CONVERSATION_IMPORT_DEFAULT_MAX_SESSION_FILE_BYTES
}
/** Import ledger-message ids are namespaced so native producers can never collide. */
const CONVERSATION_IMPORT_MESSAGE_ID_PREFIX = "imported-"

export function buildConversationImportConversationKey(
  sourceId: ConversationImportSourceId,
  externalId: string,
): string {
  return `${sourceId}:${externalId}`
}

/**
 * Ordinary generation-1 IDs retain their original encoding. Ambiguous tuples
 * use v2; existing records can explicitly retain the legacy encoding.
 */
export function buildConversationImportIdempotencyKey(
  sourceId: ConversationImportSourceId,
  externalId: string,
  generation = 1,
  identityVersion?: 1 | 2,
): string {
  if (identityVersion !== 1 && (generation > 1 || /#g[0-9]+$/.test(externalId) || externalId.includes("\0"))) {
    return `conversation-import-v2:${JSON.stringify([sourceId, externalId, generation])}`
  }
  const suffix = generation > 1 ? `#g${generation}` : ""
  return `conversation-import:${sourceId}:${externalId}${suffix}`
}

export function buildConversationImportMessageId(
  sourceId: ConversationImportSourceId,
  conversationExternalId: string,
  messageExternalId: string,
  generation = 1,
  identityVersion?: 1 | 2,
): string {
  if (identityVersion !== 1 && (generation > 1 || /#g[0-9]+$/.test(conversationExternalId) || conversationExternalId.includes("\0") || messageExternalId.includes("\0"))) {
    const digest = createHash("sha256").update(JSON.stringify([sourceId, conversationExternalId, generation, messageExternalId])).digest("hex").slice(0, 40)
    return `${CONVERSATION_IMPORT_MESSAGE_ID_PREFIX}v2-${sourceId}-${digest}`
  }
  const namespacedConversationId = generation > 1
    ? `${conversationExternalId}#g${generation}`
    : conversationExternalId
  const digest = createHash("sha256")
    .update(`${sourceId}\0${namespacedConversationId}\0${messageExternalId}`)
    .digest("hex")
    .slice(0, 40)
  return `${CONVERSATION_IMPORT_MESSAGE_ID_PREFIX}${sourceId}-${digest}`
}

export function isConversationImportMessageId(messageId: string): boolean {
  return messageId.startsWith(CONVERSATION_IMPORT_MESSAGE_ID_PREFIX)
}

/**
 * What a per-conversation sync did. The vocabulary is deliberately explicit:
 * the UI must never say "synced" when the real outcome was a fork.
 */
export type ConversationImportSyncOutcome =
  /** Nothing new upstream. */
  | "up_to_date"
  /** Mirror was untouched locally, so new upstream turns appended in place. */
  | "fast_forwarded"
  /**
   * The mirror diverged (the user continued it in Codevalanche), so upstream
   * continues in a NEW conversation and the local one is left exactly as is.
   */
  | "forked"
  /** This conversation was never imported. */
  | "not_imported"
  /** A previous mirror the user claimed; upstream now tracks another one. */
  | "released"
  /** Source app gone, conversation deleted upstream, or file-only source. */
  | "source_unavailable"

export type ConversationImportProvenance = {
  sourceId: ConversationImportSourceId
  sourceLabel: string
  externalId: string
  workspaceId: string
  conversationId: string
  /** False for released mirrors: they keep their content but stop following. */
  tracking: boolean
  generation: number
  /** The user wrote in this conversation, so it is theirs now, not a mirror. */
  hasLocalMessages: boolean
  pendingUpstreamMessageCount: number
  lastSyncAt: string | null
  /** The conversation that currently follows upstream (may be this one). */
  trackingConversationId: string
  /** Scanning adapter present and able to re-read one conversation. */
  supportsForceSync: boolean
}

export type ConversationImportSyncResult = {
  outcome: ConversationImportSyncOutcome
  messagesImported: number
  /** Conversation that now mirrors upstream after this action. */
  trackingConversationId: string
  /** Set only on "forked": the freshly created upstream mirror. */
  forkedConversationId: string | null
  forkedTitle: string | null
  error: string | null
}

/**
 * Bounded title derivation shared by every adapter so imported rows read the
 * same regardless of source.
 */
export function buildExternalConversationTitleFromText(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  if (!collapsed) return ""
  return collapsed.length > 80 ? `${truncateCodevalancheText(collapsed, 79).trimEnd()}…` : collapsed
}
