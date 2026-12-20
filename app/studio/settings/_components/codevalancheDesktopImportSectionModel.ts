import {
  formatCodevalancheSettingsRelativeTime,
  translateCodevalancheSettings as settingsT,
} from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import type { ImportSourceDetection } from "../../../../lib/generated/contracts/import-source/index.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { t3ImportScope } from "./t3ImportScope.ts"

// Pure presentation model for the Import settings section.
//
// No React and no fetch: every rule the section needs - what a source card
// says, how a run outcome is worded, how history is ordered and capped - lives
// here so the node test runner can pin it without a DOM. The component renders
// this model's answers; it never re-derives them.

export const CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/sources") + "?apps=settings"
export const CODEVALANCHE_DESKTOP_IMPORT_ZCODE_PREVIEW_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/sources") + "?apps=zcode"
export const CODEVALANCHE_DESKTOP_IMPORT_T3_PREVIEW_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/sources") + "?apps=t3-code"
export const CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/status")
export const CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/run")
export const CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/autosync")
export const CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/import/chatgpt-export")

export const CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID = "chatgpt-export"

export const CODEVALANCHE_DESKTOP_IMPORT_HISTORY_LIMIT = 10

export type CodevalancheDesktopImportSource = ImportSourceDetection & {
  manualT3?: boolean
  t3Preview?: string
}

export interface CodevalancheDesktopImportRunSummary {
  id: string
  sourceId: string
  mode: "manual" | "autosync"
  startedAt: string
  finishedAt: string
  conversationsImported: number
  conversationsUpdated: number
  messagesImported: number
  /** Conversations in an imported file that were empty or unreadable. */
  conversationsSkipped?: number
  error: string | null
}

export interface CodevalancheDesktopImportStatus {
  autosyncEnabled: boolean
  autosyncUpdatedAt: string | null
  /** Absent on an older server: enabled is not evidence of watcher health. */
  syncHealth?: { running: boolean; healthy: boolean; retryScheduled: boolean | null }
  lastSyncBySource: Readonly<Record<string, string | null>>
  mappedConversationCount: number
  history: readonly CodevalancheDesktopImportRunSummary[]
}

export interface CodevalancheDesktopImportRunOutcome {
  message: string
  isError: boolean
}

export interface CodevalancheDesktopImportSourceCardView {
  sourceId: string
  title: string
  stateLabel: string
  stateTone: "muted" | "warning" | "ready"
  lastSyncLabel: string
  storagePath: string | null
  canImport: boolean
  canCheck?: boolean
  detectionLabel?: string
  detectionOnly?: boolean
  manualLimit?: string
}

export interface CodevalancheDesktopImportHistoryRowView {
  id: string
  sourceLabel: string
  modeLabel: string
  whenLabel: string
  whenIso: string
  countsLabel: string
  error: string | null
}

const CODEVALANCHE_DESKTOP_IMPORT_FALLBACK_LABEL_KEYS: Readonly<Record<string, CodevalancheSettingsTranslationKey>> = Object.freeze({
  "chatgpt-export": "settings.import.chatgptExport",
})

export function codevalancheDesktopImportSourceFallbackLabel(sourceId: string): string {
  return CODEVALANCHE_DESKTOP_IMPORT_FALLBACK_LABEL_KEYS[sourceId]
    ? settingsT(CODEVALANCHE_DESKTOP_IMPORT_FALLBACK_LABEL_KEYS[sourceId]!)
    : sourceId === "t3-code" ? "T3 Code" : sourceId === "zcode" ? "ZCode" : sourceId === "claude-code" ? "Claude Code" : sourceId === "codex" ? "Codex" : sourceId === "cursor" ? "Cursor" : sourceId
}

// ---------------------------------------------------------------------------
// Payload normalization. Every reader tolerates junk: a malformed field
// degrades to its empty value, never to a throw in the component.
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
  return typeof value === "string" && value.length > 0 ? value : null
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function readErrorMessage(payload: unknown, fallback: string): string {
  const record = readRecord(payload)
  const error = record ? record.error : null
  return typeof error === "string" && error.trim().length > 0 ? error : fallback
}

function normalizeCodevalancheDesktopImportSource(value: unknown): CodevalancheDesktopImportSource | null {
  const record = readRecord(value)
  if (!record) return null
  const sourceId = readString(record.sourceId).trim()
  if (!sourceId) return null
  return {
    sourceId,
    label: readString(record.label).trim() || codevalancheDesktopImportSourceFallbackLabel(sourceId),
    installed: record.installed === true,
    available: record.available === true,
    unavailableReason: readStringOrNull(record.unavailableReason),
    conversationCount: readCount(record.conversationCount),
    storagePath: readStringOrNull(record.storagePath),
  }
}

export function normalizeCodevalancheDesktopImportSourcesPayload(
  payload: unknown,
): { ok: true; sources: readonly CodevalancheDesktopImportSource[] } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true) {
    return { ok: false, error: readErrorMessage(payload, "Codevalanche could not read which apps can be imported.") }
  }
  const raw = Array.isArray(record.sources) ? record.sources : []
  const sources: CodevalancheDesktopImportSource[] = []
  for (const entry of raw) {
    const source = normalizeCodevalancheDesktopImportSource(entry)
    if (!source) continue
    if (source.sourceId === "t3-code" && record.manualT3 === true) {
      const id = readString(record.t3Preview)
      const confirmed = source.available && source.conversationCount > 0 && /^[a-f0-9]{64}$/u.test(id)
      sources.push({ ...source, manualT3: true, t3Preview: confirmed ? id : undefined,
        available: confirmed || (source.available && source.conversationCount === 0) })
    } else sources.push(source)
  }
  return { ok: true, sources }
}

function normalizeCodevalancheDesktopImportRunSummary(value: unknown, fallbackIndex = 0): CodevalancheDesktopImportRunSummary {
  const record = readRecord(value) ?? {}
  const error = readStringOrNull(record.error)
  return {
    id: readString(record.id).trim() || `import-run-${fallbackIndex}`,
    sourceId: readString(record.sourceId).trim() || "unknown",
    mode: record.mode === "autosync" ? "autosync" : "manual",
    startedAt: readString(record.startedAt),
    finishedAt: readString(record.finishedAt),
    conversationsImported: readCount(record.conversationsImported),
    conversationsUpdated: readCount(record.conversationsUpdated),
    messagesImported: readCount(record.messagesImported),
    conversationsSkipped: readCount(record.conversationsSkipped),
    error,
  }
}

export function normalizeCodevalancheDesktopImportStatusPayload(
  payload: unknown,
): { ok: true; status: CodevalancheDesktopImportStatus } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true) {
    return { ok: false, error: readErrorMessage(payload, "Codevalanche could not read the import status.") }
  }
  const autosync = readRecord(record.autosync) ?? {}
  const sync = readRecord(record.sync)
  const rawSources = readRecord(record.sources) ?? {}
  const lastSyncBySource: Record<string, string | null> = {}
  for (const [sourceId, value] of Object.entries(rawSources)) {
    const entry = readRecord(value)
    lastSyncBySource[sourceId] = entry ? readStringOrNull(entry.lastSyncAt) : null
  }
  const rawHistory = Array.isArray(record.history) ? record.history : []
  return {
    ok: true,
    status: {
      autosyncEnabled: autosync.enabled === true,
      autosyncUpdatedAt: readStringOrNull(autosync.updatedAt),
      ...(sync && typeof sync.running === "boolean" && typeof sync.healthy === "boolean" ? {
        syncHealth: { running: sync.running, healthy: sync.healthy, retryScheduled: typeof sync.retryScheduled === "boolean" ? sync.retryScheduled : null },
      } : {}),
      lastSyncBySource,
      mappedConversationCount: readCount(record.mappedConversationCount),
      history: rawHistory.map((entry, index) => normalizeCodevalancheDesktopImportRunSummary(entry, index)),
    },
  }
}

export function normalizeCodevalancheDesktopImportRunResponse(
  payload: unknown,
): { ok: true; runs: readonly CodevalancheDesktopImportRunSummary[] } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true) {
    return { ok: false, error: readErrorMessage(payload, "The import did not run.") }
  }
  const raw = Array.isArray(record.runs) ? record.runs : []
  return { ok: true, runs: raw.map((entry, index) => normalizeCodevalancheDesktopImportRunSummary(entry, index)) }
}

export function normalizeCodevalancheDesktopImportAutosyncResponse(
  payload: unknown,
): { ok: true; enabled: boolean; updatedAt: string | null } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true) {
    return { ok: false, error: readErrorMessage(payload, "Codevalanche could not update background sync.") }
  }
  const autosync = readRecord(record.autosync) ?? {}
  return { ok: true, enabled: autosync.enabled === true, updatedAt: readStringOrNull(autosync.updatedAt) }
}

export function normalizeCodevalancheDesktopImportChatgptExportResponse(
  payload: unknown,
): { ok: true; run: CodevalancheDesktopImportRunSummary } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true) {
    return { ok: false, error: readErrorMessage(payload, "The ChatGPT export could not be imported.") }
  }
  return { ok: true, run: normalizeCodevalancheDesktopImportRunSummary(record.run) }
}

// ---------------------------------------------------------------------------
// Formatting.
// ---------------------------------------------------------------------------

/**
 * Relative time with deterministic buckets so tests can pin exact strings.
 * Empty or unparsable input yields "" - the caller decides what absence means
 * ("Never synced" for a sync stamp, "Unknown time" for a history row).
 */
export function formatCodevalancheDesktopImportRelativeTime(iso: string | null, now: number): string {
  if (!iso) return ""
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return ""
  // A sync cannot have happened in the future: a stamp ahead of this clock is skew, so it reads "just now".
  return formatCodevalancheSettingsRelativeTime(Math.min(timestamp, now), now)
}

export function formatCodevalancheDesktopImportLastSync(iso: string | null, now: number): string {
  const relative = formatCodevalancheDesktopImportRelativeTime(iso, now)
  return relative ? settingsT("settings.import.lastSynced", { relative }) : settingsT("settings.import.neverSynced")
}

export function formatCodevalancheDesktopImportConversationCount(count: number): string {
  if (count === 0) return settingsT("settings.import.noConversationsFound")
  return settingsT("settings.import.conversationsFound", { count })
}

/**
 * An errored run names the import action and its recovery step. Service text
 * is never display copy, including in history or a Details disclosure.
 */
export function formatCodevalancheDesktopImportRunOutcome(run: CodevalancheDesktopImportRunSummary): CodevalancheDesktopImportRunOutcome {
  if (run.error) return {
    message: settingsT(run.sourceId === CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID
      ? "settings.import.theChatgptExportCouldNotBeImported"
      : "settings.import.theImportDidNotRun"),
    isError: true,
  }
  const withSkipped = (message: string) => (run.conversationsSkipped ?? 0) > 0
    ? settingsT("settings.import.outcome.withSkipped", { message, count: run.conversationsSkipped ?? 0 })
    : message
  if (run.conversationsImported === 0 && run.conversationsUpdated === 0 && run.messagesImported === 0) {
    return { message: withSkipped(settingsT("settings.import.nothingNewToImport")), isError: false }
  }
  const conversations = settingsT("settings.import.outcome.conversations", { count: run.conversationsImported })
  const messages = settingsT("settings.import.outcome.messages", { count: run.messagesImported })
  return {
    message: withSkipped(run.conversationsUpdated > 0
      ? settingsT("settings.import.outcome.completeWithUpdates", {
          conversations,
          updated: settingsT("settings.import.outcome.updated", { count: run.conversationsUpdated }),
          messages,
        })
      : settingsT("settings.import.outcome.complete", { conversations, messages })),
    isError: false,
  }
}

// ---------------------------------------------------------------------------
// Derived views.
// ---------------------------------------------------------------------------

export function buildCodevalancheDesktopImportSourceCardView(input: {
  source: CodevalancheDesktopImportSource
  lastSyncAt: string | null
  now: number
}): CodevalancheDesktopImportSourceCardView {
  const { source } = input
  const title = source.label || codevalancheDesktopImportSourceFallbackLabel(source.sourceId)
  const lastSyncLabel = input.lastSyncAt ? formatCodevalancheDesktopImportLastSync(input.lastSyncAt, input.now) : ""
  const t3 = source.sourceId === "t3-code" && source.manualT3 === true
  const manual = source.sourceId === "zcode" || t3
  const detectedOnly = !manual && ["t3-code", "synara", "orca"].includes(source.sourceId)
  if (manual || detectedOnly) {
    const canImport = manual && source.available && source.conversationCount > 0 && (!t3 || !!source.t3Preview)
    const canCheck = manual && !canImport && source.unavailableReason !== "detection-only"
    const hasProfile = !source.installed || source.unavailableReason === "shared-profile"
      || (manual && source.unavailableReason !== "detection-only")
    return {
      sourceId: source.sourceId, title, canImport, canCheck, detectionOnly: detectedOnly,
      detectionLabel: [
        source.installed && settingsT("settings.common.installed"),
        hasProfile && settingsT("settings.import.localData"),
      ].filter(Boolean).join(" · "),
      manualLimit: t3 ? [t3ImportScope(["codex", "claude-code"].map(codevalancheDesktopImportSourceFallbackLabel).join(" / ")),
        source.unavailableReason === "shared-profile" ? "" : settingsT("settings.import.manualLimit")].join(" ").trim()
        : canImport ? settingsT("settings.import.manualLimit") : undefined,
      stateLabel: detectedOnly ? settingsT("settings.import.noDirectImport")
        : t3 && source.unavailableReason === "shared-profile" ? settingsT("settings.import.manualLimit")
        : source.available ? formatCodevalancheDesktopImportConversationCount(source.conversationCount)
        : source.unavailableReason === "preview" ? settingsT("settings.import.manualLimit")
        : canCheck ? settingsT("settings.import.sourceUnavailable") : settingsT("settings.import.noConversationsFound"),
      stateTone: canImport ? "ready" : "muted",
      lastSyncLabel: manual ? lastSyncLabel : "",
      storagePath: null,
    }
  }
  if (!source.installed) {
    return {
      sourceId: source.sourceId,
      title,
      stateLabel: settingsT("settings.import.notDetectedOnThisPc"),
      stateTone: "muted",
      lastSyncLabel,
      storagePath: source.storagePath,
      canImport: false,
    }
  }
  if (!source.available) {
    return {
      sourceId: source.sourceId,
      title,
      stateLabel: settingsT("settings.import.sourceUnavailable"),
      stateTone: "warning",
      lastSyncLabel,
      storagePath: source.storagePath,
      canImport: false,
    }
  }
  return {
    sourceId: source.sourceId,
    title,
    stateLabel: formatCodevalancheDesktopImportConversationCount(source.conversationCount),
    stateTone: "ready",
    lastSyncLabel,
    storagePath: source.storagePath,
    canImport: source.conversationCount > 0,
  }
}

export function sortCodevalancheDesktopImportHistory(
  history: readonly CodevalancheDesktopImportRunSummary[],
): readonly CodevalancheDesktopImportRunSummary[] {
  return [...history].sort((a, b) => {
    const aTime = Date.parse(a.startedAt)
    const bTime = Date.parse(b.startedAt)
    return (Number.isFinite(bTime) ? bTime : Number.NEGATIVE_INFINITY)
      - (Number.isFinite(aTime) ? aTime : Number.NEGATIVE_INFINITY)
  })
}

export function listCodevalancheDesktopImportHistoryRows(input: {
  history: readonly CodevalancheDesktopImportRunSummary[]
  sources: readonly CodevalancheDesktopImportSource[]
  now: number
  limit?: number
}): readonly CodevalancheDesktopImportHistoryRowView[] {
  const limit = input.limit ?? CODEVALANCHE_DESKTOP_IMPORT_HISTORY_LIMIT
  const labelBySourceId = new Map(input.sources.map((source) => [source.sourceId, source.label]))
  return sortCodevalancheDesktopImportHistory(input.history).slice(0, limit).map((run) => ({
    id: run.id,
    sourceLabel: labelBySourceId.get(run.sourceId) || codevalancheDesktopImportSourceFallbackLabel(run.sourceId),
    modeLabel: run.mode === "autosync" ? settingsT("settings.import.autoSync") : settingsT("settings.import.manual"),
    whenLabel: formatCodevalancheDesktopImportRelativeTime(run.startedAt, input.now) || settingsT("settings.import.unknownTime"),
    whenIso: run.startedAt,
    // Counts stay factual even for an errored run; the error is its own field
    // so the row can show both without the counts implying success.
    countsLabel: formatCodevalancheDesktopImportRunOutcome({ ...run, error: null }).message,
    error: run.error ? formatCodevalancheDesktopImportRunOutcome(run).message : null,
  }))
}

export function buildCodevalancheDesktopChatgptExportRequest(
  filePath: string,
): { ok: true; body: { filePath: string } } | { ok: false; key: CodevalancheSettingsTranslationKey; message: string } {
  const trimmed = filePath.trim()
  if (!trimmed) {
    const key = "settings.import.enterThePathToConversationsJsonOrThe"
    return { ok: false, key, message: settingsT(key) }
  }
  return { ok: true, body: { filePath: trimmed } }
}
