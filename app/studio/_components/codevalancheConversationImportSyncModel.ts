// Pure presentation model for per-conversation import provenance and the
// "Sync from <app>" quick action.
//
// No React and no fetch: the two endpoint paths, the readers of their
// replies, and every user-visible string live here so the node test
// runner can pin them without a DOM. The options menus and the chat header
// render this model's answers directly.

import { archiveImport, archiveImportQuery, type ArchiveImportInput, type ImportProvenance, type SyncRow } from "../../../lib/generated/contracts/import-source/archive-import.ts"
import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT, type CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"

export const CODEVALANCHE_CONVERSATION_IMPORT_PROVENANCE_ENDPOINT = archiveImport.ImportConversation.path
export const CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT = archiveImport.ImportSync.path

// The native contract keeps unknown source IDs and future outcomes readable.
export type ConversationImportProvenanceView = ReturnType<typeof ImportProvenance.parse>
export type ImportedConversationUpdate = ReturnType<typeof SyncRow.parse>

export interface ConversationImportMenuItemView {
  label: string
  disabled: boolean
  /** Why the item is dead, for the item's `title`. Null when it is live. */
  disabledReason: string | null
}

/**
 * Only used when the server omits `sourceLabel`. Mirrors the labels the user
 * already reads in Settings -> Import so one app never has two names.
 */
const CONVERSATION_IMPORT_SOURCE_FALLBACK_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  zcode: "ZCode",
  "chatgpt-export": "ChatGPT export",
})

export function conversationImportSourceFallbackLabel(sourceId: string): string {
  return CONVERSATION_IMPORT_SOURCE_FALLBACK_LABELS[sourceId] ?? sourceId
}

// ---------------------------------------------------------------------------
// Endpoints.
// ---------------------------------------------------------------------------

export function buildConversationImportProvenancePath(input: {
  workspaceId: string
  conversationId: string
  /**
   * Ask the server to peek at the source app (one file read) so the caller can
   * show how many upstream turns are not here yet. The menu opts in because it
   * renders a count; the always-on header chip does not, so switching
   * conversations never pays for disk I/O.
   */
  checkUpstream?: boolean
}): string {
  return archiveImportQuery("ImportConversation", {
    workspaceId: input.workspaceId, conversationId: input.conversationId,
    ...(input.checkUpstream ? { checkUpstream: "1" } : {}),
  })
}

export function buildConversationImportSyncRequestBody(input: {
  workspaceId: string
  conversationId: string
}): ArchiveImportInput["ImportSync"] {
  return { workspaceId: input.workspaceId, conversationId: input.conversationId }
}

// ---------------------------------------------------------------------------
// Reply reading. The shapes come from Rust; a reply that breaks them is refused.
// ---------------------------------------------------------------------------

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textOrNull(value: string | null | undefined): string | null {
  return value?.trim() || null
}

function readErrorMessage(payload: unknown, fallback: string): string {
  const record = readRecord(payload)
  const error = record ? record.error : null
  return typeof error === "string" && error.trim().length > 0 ? error.trim() : fallback
}

/** Authored fallback stays semantic; external errors retain their own text. */
export function resolveConversationImportSyncFailureMessage(payload: unknown): string | CodevalancheStudioMessage {
  return readErrorMessage(payload, "") || createCodevalancheStudioMessage("studio.remaining.import.syncFailed")
}

const legacyProvenance = archiveImport.ImportConversation.response.shape.provenance.unwrap().partial()

// Only an explicit null can be cached as absent. Invalid replies remain retryable.
export function readConversationImportProvenanceReceipt(payload: unknown, workspaceId: string, conversationId: string) {
  const raw = readRecord(payload)
  if (!raw || raw.error != null || raw.errorCode != null || (raw.ok !== undefined && raw.ok !== true)) return undefined
  const received = archiveImport.ImportConversation.response.safeParse(raw)
  if (received.success && received.data.provenance === null) return null
  const row = received.data?.provenance ?? legacyProvenance.safeParse("provenance" in raw ? raw.provenance : raw).data
  if (!row || (row.workspaceId !== undefined && row.workspaceId !== workspaceId) ||
      (row.conversationId !== undefined && row.conversationId !== conversationId) ||
      (row.tracking && row.trackingConversationId !== undefined && row.trackingConversationId !== conversationId)) return undefined
  const sourceId = textOrNull(row.sourceId)
  if (!sourceId) return undefined
  const ownId = row.conversationId?.trim() ?? ""
  // What an older reply left out is not claimed: the action stays disabled, never a live button that cannot sync.
  return {
    sourceId,
    sourceLabel: textOrNull(row.sourceLabel) ?? conversationImportSourceFallbackLabel(sourceId),
    externalId: row.externalId?.trim() ?? "",
    workspaceId: row.workspaceId?.trim() ?? "",
    conversationId: ownId,
    tracking: row.tracking ?? false,
    generation: row.generation ?? 0,
    hasLocalMessages: row.hasLocalMessages ?? false,
    pendingUpstreamMessageCount: row.pendingUpstreamMessageCount ?? 0,
    lastSyncAt: textOrNull(row.lastSyncAt),
    trackingConversationId: textOrNull(row.trackingConversationId) ?? ownId,
    supportsForceSync: row.supportsForceSync ?? false,
  } satisfies ConversationImportProvenanceView
}

export function readConversationImportSyncReceipt(payload: unknown, conversationId: string) {
  const raw = readRecord(payload)
  if (!raw || raw.error != null || raw.errorCode != null) return null
  const received = archiveImport.ImportSync.response.safeParse(raw)
  if (!received.success) return null
  const row = received.data.result
  const outcome = row.outcome.trim()
  if (outcome !== row.outcome) return null
  if (outcome === "forked") {
    const id = row.forkedConversationId
    if (row.error !== null || !id || id.trim() !== id || id === conversationId || id !== row.trackingConversationId) return null
  } else if (outcome === "fast_forwarded" || outcome === "up_to_date") {
    if (row.error !== null || row.trackingConversationId !== conversationId || row.forkedConversationId !== null ||
        row.forkedTitle !== null || (outcome === "up_to_date" && row.messagesImported !== 0)) return null
  }
  return {
    ...row,
    trackingConversationId: row.trackingConversationId.trim(),
    forkedConversationId: textOrNull(row.forkedConversationId),
    forkedTitle: textOrNull(row.forkedTitle),
    error: textOrNull(row.error),
  } satisfies ImportedConversationUpdate
}

// ---------------------------------------------------------------------------
// Copy.
// ---------------------------------------------------------------------------

function resolveSourceLabel(sourceLabel: string): string {
  return sourceLabel.trim() || studioT("studio.remaining.import.sourceApp")
}

function buildForceSyncUnsupportedReason(provenance: ConversationImportProvenanceView): string {
  const label = resolveSourceLabel(provenance.sourceLabel)
  if (provenance.sourceId === "chatgpt-export") {
    return studioT("studio.remaining.import.exportCannotBeReread", { label })
  }
  return studioT("studio.remaining.import.cannotReread", { label })
}

/**
 * The one item the options menus add. Null means "render nothing", which is
 * also what a menu must do while provenance is still unknown.
 *
 * The item exists for exactly one job: pull the source app's newest turns into
 * a conversation that still mirrors it — the "my agent over there just finished,
 * I want it here NOW" case. So it is offered only while this conversation is
 * still a mirror.
 *
 * The moment the user writes here, the conversation is theirs: syncing it means
 * nothing any more (upstream continues in its own conversation instead), so the
 * option disappears rather than lingering as a button whose effect the user
 * would have to reason about. The header chip stays, and says why.
 *
 * A disabled item never carries the "(n new)" count: those messages are queued
 * against whichever conversation still tracks upstream, and advertising them on
 * a copy that cannot receive them is a promise Codevalanche would break.
 */
export function buildConversationImportMenuItem(
  provenance: ConversationImportProvenanceView | null,
): ConversationImportMenuItemView | null {
  if (!provenance) return null
  // Claimed by the user (here or in an earlier generation): not a mirror.
  if (provenance.hasLocalMessages || !provenance.tracking) return null
  const sourceLabel = resolveSourceLabel(provenance.sourceLabel)
  const label = studioT("studio.remaining.import.syncFrom", { label: sourceLabel })
  if (!provenance.supportsForceSync) {
    return { label, disabled: true, disabledReason: buildForceSyncUnsupportedReason(provenance) }
  }
  return {
    label: provenance.pendingUpstreamMessageCount > 0
      ? studioT("studio.remaining.import.syncFromNewCount", {
        label: sourceLabel,
        count: provenance.pendingUpstreamMessageCount,
      })
      : label,
    disabled: false,
    disabledReason: null,
  }
}

/**
 * One sentence for what a sync did. The vocabulary stays honest per outcome:
 * a fork is never worded as a sync, and an outcome Codevalanche could not read
 * reports that instead of guessing a happy path.
 */
export function buildConversationImportSyncOutcomeMessage(
  result: ImportedConversationUpdate,
  sourceLabel: string,
): string {
  const label = resolveSourceLabel(sourceLabel)
  switch (result.outcome) {
    case "fast_forwarded":
      return studioT("studio.remaining.import.syncedMessageCount", { count: result.messagesImported, label })
    case "forked": {
      const title = result.forkedTitle?.trim()
      return title
        ? studioT("studio.remaining.import.forkedWithTitle", { label, title })
        : studioT("studio.remaining.import.forkedNewConversation", { label })
    }
    case "up_to_date":
      return studioT("studio.remaining.import.upToDate", { label })
    case "released":
      return studioT("studio.remaining.import.released", { label })
    case "not_imported":
      return result.error?.trim() || studioT("studio.remaining.import.notImported")
    case "source_unavailable":
      return result.error?.trim() || studioT("studio.remaining.import.sourceUnavailable", { label })
    default:
      return result.error?.trim() || studioT("studio.remaining.import.unknownOutcome", { label })
  }
}
