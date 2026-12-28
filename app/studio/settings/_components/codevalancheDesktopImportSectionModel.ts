import {
  formatCodevalancheSettingsRelativeTime,
  translateCodevalancheSettings as settingsT,
} from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { isRecord } from "../../../../lib/isRecord.ts"
import { importReadPolicy, type ImportSourceDetection } from "../../../../lib/generated/contracts/import-source/index.ts"
import { acceptsArchiveImport, archiveImport, archiveImportQuery, Autosync, Detection, ImportRun, Preview, SourceList, Status, type ArchiveImportInput } from "../../../../lib/generated/contracts/import-source/archive-import.ts"
import { t3ImportScope } from "./t3ImportScope.ts"
export { archiveImport, type ArchiveImportInput }

// Pure presentation model for the Import settings section.
//
// No React and no fetch: every rule the section needs - what a source card
// says, how a run outcome is worded, how history is ordered and capped - lives
// here so the node test runner can pin it without a DOM. The component renders
// this model's answers; it never re-derives them.

export const CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT = archiveImportQuery("ImportSources", { apps: "settings" })
export const CODEVALANCHE_DESKTOP_IMPORT_ZCODE_PREVIEW_ENDPOINT = archiveImportQuery("ImportSources", { apps: "zcode" })
export const CODEVALANCHE_DESKTOP_IMPORT_T3_PREVIEW_ENDPOINT = archiveImportQuery("ImportSources", { apps: "t3-code" })
export const CODEVALANCHE_DESKTOP_IMPORT_CONVERSATIONS_ENDPOINT = archiveImportQuery("ImportSources", { apps: "conversations" })
export const CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT = archiveImport.ImportStatus.path
export const CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT = archiveImport.ImportRunPost.path
export const CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT = archiveImport.ImportAutosync.path
export const CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_ENDPOINT = archiveImport.ImportFile.path

export const CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID = importReadPolicy.fileSource

export type CodevalancheDesktopImportSource = ImportSourceDetection & {
  manualT3?: boolean
  t3Preview?: string
}

export type CodevalancheDesktopImportRunSummary = Omit<ReturnType<typeof ImportRun.parse>, "mode"> & {
  mode: "manual" | "autosync"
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
  return isRecord(value) ? value : null
}

// Older builds omit watcher information, display labels and some counts.
// Keep the downstream identity, history and partial-result checks.
const runReceipt = ImportRun.partial().required({ id: true, sourceId: true })
const sourceReceipt = Detection.partial().required({ sourceId: true, installed: true, available: true, conversationCount: true })
const autosyncReceipt = Autosync.shape.autosync.partial({ updatedAt: true })
const importReaders = {
  ImportSources: SourceList.extend({ sources: sourceReceipt.array(), t3Preview: Preview.shape.t3Preview.optional() }),
  ImportRunPost: archiveImport.ImportRunPost.response.extend({ runs: runReceipt.array() }),
  ImportFile: archiveImport.ImportFile.response.extend({ run: runReceipt }),
  ImportAutosync: archiveImport.ImportAutosync.response.extend({ autosync: autosyncReceipt }),
  ImportStatus: archiveImport.ImportStatus.response.partial({ sync: true, sources: true, mappedConversationCount: true, releasedConversationCount: true })
    .extend({ autosync: autosyncReceipt, history: runReceipt.array(), sync: Status.shape.sync.partial().optional() }),
}

// Earlier transports can omit HTTP metadata. A numeric provisional status
// never confirms a read or a write, even if its body looks successful.
type ImportResponse = Pick<Response, "json"> & Partial<Pick<Response, "ok" | "status">>

async function readImportBody(response: ImportResponse, operation: keyof typeof importReaders) {
  if (!acceptsArchiveImport(operation, response)) return null
  const body: unknown = await response.json().catch(() => null)
  if (!isRecord(body) || body.error != null || body.errorCode != null) return null
  return body
}

export async function readImportResponse(
  response: ImportResponse,
  operation: keyof typeof importReaders = "ImportRunPost",
): Promise<unknown> {
  const body = await readImportBody(response, operation)
  return body && importReaders[operation].safeParse(body).success ? body : null
}

// Display-only. A partial list is never a preview or a write receipt.
export async function readImportOverview(response: ImportResponse, operation: "ImportSources" | "ImportStatus") {
  const body = await readImportBody(response, operation)
  const field = operation === "ImportSources" ? "sources" : "history"
  const rows = body?.[field]
  if (!body || !Array.isArray(rows)) return null
  const counts = new Map<string, number>()
  if (field === "sources") {
    for (const row of rows) {
      if (isRecord(row) && isId(row.sourceId)) counts.set(row.sourceId, (counts.get(row.sourceId) ?? 0) + 1)
    }
  }
  const valid = rows.filter(row => field === "sources"
    ? sourceReceipt.safeParse(row).success && isRecord(row) && isId(row.sourceId) && counts.get(row.sourceId) === 1
    : runReceipt.safeParse(row).success && isRunReceipt(row, null, true))
  if (rows.length && !valid.length) return null
  const data = { ...body, [field]: valid }
  if (!importReaders[operation].safeParse(data).success) return null
  return { complete: rows.length === valid.length, data }
}

const isCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const isId = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.trim() === value
function isRunReceipt(value: unknown, source?: string | null, history = false) {
  return isRecord(value) && isId(value.id) && isId(value.sourceId) && (!source || value.sourceId === source) &&
    (value.mode === undefined || value.mode === "manual" || (history && value.mode === "autosync")) &&
    (value.error == null || (typeof value.error === "string" && value.error.trim() !== "")) &&
    (typeof value.error === "string" || isCount(value.messagesImported)) &&
    importReadPolicy.counts.every(field => value[field] === undefined || isCount(value[field]))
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
  if (!record || record.ok !== true || record.error != null) {
    return { ok: false, error: readErrorMessage(payload, "Codevalanche could not read which apps can be imported.") }
  }
  if (!Array.isArray(record.sources)) return { ok: false, error: "Codevalanche could not read which apps can be imported." }
  const raw = record.sources
  const sources: CodevalancheDesktopImportSource[] = []
  for (const entry of raw) {
    const source = normalizeCodevalancheDesktopImportSource(entry)
    if (!source || !isRecord(entry) || !isId(entry.sourceId) || typeof entry.available !== "boolean" ||
        typeof entry.installed !== "boolean" || !isCount(entry.conversationCount) ||
        sources.some(other => other.sourceId === source.sourceId)) {
      return { ok: false, error: "Codevalanche could not read which apps can be imported." }
    }
    if (source.sourceId === "t3-code" && record.manualT3 === true) {
      const id = readString(record.t3Preview)
      const confirmed = source.available && source.conversationCount > 0 && id.length === importReadPolicy.previewHex && /^[a-f0-9]+$/iu.test(id)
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
  if (!record || record.ok !== true || record.error != null || !Array.isArray(record.history) ||
      record.history.some(row => !isRunReceipt(row, null, true)) ||
      !isRecord(record.autosync) || typeof record.autosync.enabled !== "boolean" ||
      (record.mappedConversationCount !== undefined && !isCount(record.mappedConversationCount))) {
    return { ok: false, error: readErrorMessage(payload, "Codevalanche could not read the import status.") }
  }
  const autosync = record.autosync
  const sync = readRecord(record.sync)
  const rawSources = readRecord(record.sources) ?? {}
  const lastSyncBySource: Record<string, string | null> = {}
  for (const [sourceId, value] of Object.entries(rawSources)) {
    const entry = readRecord(value)
    lastSyncBySource[sourceId] = entry ? readStringOrNull(entry.lastSyncAt) : null
  }
  const rawHistory = record.history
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
  payload: unknown, sourceId?: string | null,
): { ok: true; runs: readonly CodevalancheDesktopImportRunSummary[] } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true || record.error != null) {
    return { ok: false, error: readErrorMessage(payload, "The import did not run.") }
  }
  const raw = record.runs
  if (!Array.isArray(raw) || (sourceId && raw.length !== 1) || raw.some(row => !isRunReceipt(row, sourceId)) ||
      new Set(raw.map(row => row.sourceId)).size !== raw.length) {
    return { ok: false, error: "The import did not run." }
  }
  return { ok: true, runs: raw.map((entry, index) => normalizeCodevalancheDesktopImportRunSummary(entry, index)) }
}

export function normalizeCodevalancheDesktopImportAutosyncResponse(
  payload: unknown, expected?: boolean,
): { ok: true; enabled: boolean; updatedAt: string | null } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true || record.error != null) {
    return { ok: false, error: readErrorMessage(payload, "Codevalanche could not update background sync.") }
  }
  const autosync = readRecord(record.autosync)
  if (typeof autosync?.enabled !== "boolean" || (expected !== undefined && autosync.enabled !== expected)) {
    return { ok: false, error: "Codevalanche could not update background sync." }
  }
  return { ok: true, enabled: autosync.enabled === true, updatedAt: readStringOrNull(autosync.updatedAt) }
}

export function normalizeCodevalancheDesktopImportChatgptExportResponse(
  payload: unknown,
): { ok: true; run: CodevalancheDesktopImportRunSummary } | { ok: false; error: string } {
  const record = readRecord(payload)
  if (!record || record.ok !== true || record.error != null) {
    return { ok: false, error: readErrorMessage(payload, "The ChatGPT export could not be imported.") }
  }
  if (!isRunReceipt(record.run, importReadPolicy.fileSource)) return { ok: false, error: "The ChatGPT export could not be imported." }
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
}): readonly CodevalancheDesktopImportHistoryRowView[] {
  const labelBySourceId = new Map(input.sources.map((source) => [source.sourceId, source.label]))
  return sortCodevalancheDesktopImportHistory(input.history).map((run) => ({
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
): { ok: true; body: ArchiveImportInput["ImportFile"] } | { ok: false; key: CodevalancheSettingsTranslationKey; message: string } {
  const trimmed = filePath.trim()
  if (trimmed.length < importReadPolicy.pathUtf16.min || trimmed.length > importReadPolicy.pathUtf16.max) {
    const key = "settings.import.enterThePathToConversationsJsonOrThe"
    return { ok: false, key, message: settingsT(key) }
  }
  return { ok: true, body: { filePath: trimmed } }
}
