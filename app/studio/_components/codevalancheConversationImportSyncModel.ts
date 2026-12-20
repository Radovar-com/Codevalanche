// Pure presentation model for per-conversation import provenance and the
// "Sync from <app>" quick action.
//
// No React and no fetch: the two endpoint shapes, the tolerant readers for
// their responses, and every user-visible string live here so the node test
// runner can pin them without a DOM. The options menus and the chat header
// render this model's answers; they never re-derive them.
//
// The contract types are pulled in with `import type` ONLY. Their module
// reaches `node:crypto`, and a value edge would drag that into the Studio
// client bundle (see tests/codevalanche-studio-client-graph-server-only-imports).

import type {
  ConversationImportProvenance,
  ConversationImportSyncResult,
} from "@/lib/desktop/conversation-import/conversationImportTypes.ts"
import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT, type CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheTranslator } from "../../../lib/localization/codevalancheLocaleMessages.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export const CODEVALANCHE_CONVERSATION_IMPORT_PROVENANCE_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/conversation")
export const CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/conversation/sync")

/** Legacy English export; UI failures are resolved semantically below. */
export const CONVERSATION_IMPORT_SYNC_FAILED_MESSAGE = createCodevalancheTranslator("en").t("studio.remaining.import.syncFailed")

/**
 * The contract shape with `sourceId` and `outcome` widened to `string`.
 *
 * A normalizer sitting on a trust boundary cannot promise the server sent one
 * of the four known source ids or one of the six known outcomes, and a source
 * added server-side must still render rather than vanish. Every real
 * `ConversationImportProvenance` is assignable to this view, so callers holding
 * the contract type lose nothing.
 */
export type ConversationImportProvenanceView =
  Omit<ConversationImportProvenance, "sourceId"> & { sourceId: string }

export type ConversationImportSyncResultView =
  Omit<ConversationImportSyncResult, "outcome"> & { outcome: string }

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
  const workspaceId = encodeURIComponent(input.workspaceId)
  const conversationId = encodeURIComponent(input.conversationId)
  const upstream = input.checkUpstream ? "&checkUpstream=1" : ""
  return `${CODEVALANCHE_CONVERSATION_IMPORT_PROVENANCE_ENDPOINT}?workspaceId=${workspaceId}&conversationId=${conversationId}${upstream}`
}

export function buildConversationImportSyncRequestBody(input: {
  workspaceId: string
  conversationId: string
}): { workspaceId: string; conversationId: string } {
  return { workspaceId: input.workspaceId, conversationId: input.conversationId }
}

// ---------------------------------------------------------------------------
// Payload normalization. Every reader tolerates junk: a malformed field
// degrades to its empty value, never to a throw inside a menu.
// ---------------------------------------------------------------------------

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function readStringOrNull(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : ""
  return text.length > 0 ? text : null
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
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

/**
 * Reads `{ ok: true, provenance }`, and also a bare provenance object so the
 * same reader can be pointed at an embedded payload. Null means exactly one
 * thing to every caller: this conversation was not imported, so no import
 * affordance may be shown for it.
 *
 * `tracking` and `supportsForceSync` need a literal `true`. A payload that
 * forgot them yields a DISABLED action with a reason, never a live button that
 * would promise a sync Codevalanche cannot perform.
 */
export function normalizeConversationImportProvenance(
  payload: unknown,
): ConversationImportProvenanceView | null {
  const record = readRecord(payload)
  if (!record || record.ok === false) return null
  const candidate = readRecord("provenance" in record ? record.provenance : record)
  if (!candidate) return null
  const sourceId = readString(candidate.sourceId).trim()
  if (!sourceId) return null
  const conversationId = readString(candidate.conversationId).trim()
  return {
    sourceId,
    sourceLabel: readString(candidate.sourceLabel).trim() || conversationImportSourceFallbackLabel(sourceId),
    externalId: readString(candidate.externalId).trim(),
    workspaceId: readString(candidate.workspaceId).trim(),
    conversationId,
    tracking: candidate.tracking === true,
    generation: readCount(candidate.generation),
    hasLocalMessages: candidate.hasLocalMessages === true,
    pendingUpstreamMessageCount: readCount(candidate.pendingUpstreamMessageCount),
    lastSyncAt: readStringOrNull(candidate.lastSyncAt),
    trackingConversationId: readString(candidate.trackingConversationId).trim() || conversationId,
    supportsForceSync: candidate.supportsForceSync === true,
  }
}

/**
 * An unreadable `outcome` degrades to "" rather than to a guess: the message
 * builder then reports that Codevalanche does not know what happened, and the
 * caller's outcome routing (refresh / navigate) simply does not fire.
 */
export function normalizeConversationImportSyncResult(
  payload: unknown,
): { ok: true; result: ConversationImportSyncResultView } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true) {
    const message = resolveConversationImportSyncFailureMessage(payload)
    return { ok: false, error: typeof message === "string" ? message : studioT(message.key, message.values) }
  }
  const raw = readRecord(record.result) ?? {}
  return {
    ok: true,
    result: {
      outcome: readString(raw.outcome).trim(),
      messagesImported: readCount(raw.messagesImported),
      trackingConversationId: readString(raw.trackingConversationId).trim(),
      forkedConversationId: readStringOrNull(raw.forkedConversationId),
      forkedTitle: readStringOrNull(raw.forkedTitle),
      error: readStringOrNull(raw.error),
    },
  }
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
  result: ConversationImportSyncResultView,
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
