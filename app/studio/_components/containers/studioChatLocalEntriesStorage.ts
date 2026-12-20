import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceConversationMessagesRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()
/**
 * Local chat entry outbox for Codevalanche Studio chat: retryable browser entries,
 * the one-time migration of legacy cached entries into the server ledger, stored-entry
 * parsing/dedup, and the readable normalization of technical desktop
 * assistant bodies.
 *
 * localStorage is only an unacknowledged outbox. Once the server accepts an
 * entry it is removed; the server conversation ledger remains the sole history.
 *
 * The outbox survives a restart because the Tauri shell serves the Studio from
 * one origin per installation (live register #30). The sync-failure toast
 * promises that retry (`studio.run.lastMessageNotSynced`); change the two together.
 *
 * #105: the outbox holds only what the Studio itself must send. A `desktop-run-*`
 * row (a steered message, a run's own turn) is the server's: it recorded it
 * before answering, and the messages route refuses it. And a row the server
 * refuses for the row itself is not retried: one such row used to fail every
 * batch it rode in, at every open, with no sign.
 */

import type { StudioChatRunLocalEntry } from "@/app/studio/_state/studioReducer"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { isCodevalancheRuntimeOwnedConversationMessageId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  formatCodevalancheRunStatusCopy,
  formatCodevalancheRunTechnicalStatusCopy,
} from "../../../../lib/localization/codevalancheRunStatusCopy.ts"
import {
  readRenamedWebStorageValue,
  resolveCodevalancheWindowWebStorage,
} from "../../../../lib/ui/codevalancheRenamedWebStorage.ts"

const STUDIO_CHAT_LOCAL_ENTRIES_STORAGE_PREFIX = "codevalanche-studio:local-entries:"

export function getStudioChatLocalEntriesStorageKey(workspaceId: string, conversationId: string) {
  return `${STUDIO_CHAT_LOCAL_ENTRIES_STORAGE_PREFIX}${workspaceId}:${conversationId}`
}

export function getStudioChatLocalEntriesMigrationStorageKey(workspaceId: string, conversationId: string) {
  return `${STUDIO_CHAT_LOCAL_ENTRIES_STORAGE_PREFIX}migrated:${workspaceId}:${conversationId}`
}

// The optimistic desktop prompt is keyed by the same draft id as Send's
// admission key. Its only durable transcript row belongs to the native run.
function isStudioSendPromptMirror(entry: StudioChatRunLocalEntry): boolean {
  return entry.role === "user" && entry.id.startsWith("desktop-user-")
}

function isStudioChatLocalEntryOwnedByOutbox(entry: StudioChatRunLocalEntry): boolean {
  return !isStudioSendPromptMirror(entry) && !isCodevalancheRuntimeOwnedConversationMessageId(entry.id)
}

export function readStoredStudioChatLocalEntries(workspaceId: string, conversationId: string): StudioChatRunLocalEntry[] {
  return readRenamedWebStorageValue<StudioChatRunLocalEntry[]>({
    storage: resolveCodevalancheWindowWebStorage(),
    key: getStudioChatLocalEntriesStorageKey(workspaceId, conversationId),
    validate: (raw) => {
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw) as unknown
        if (!Array.isArray(parsed)) return null
        return (parsed.map(parseStoredStudioChatLocalEntry).filter(Boolean) as StudioChatRunLocalEntry[])
          .filter((entry) => !isStudioSendPromptMirror(entry))
          .map(normalizeStoredStudioChatAssistantBody)
      } catch {
        return null
      }
    },
  }) ?? []
}

export function appendStoredStudioChatLocalEntries(
  workspaceId: string,
  conversationId: string,
  entries: StudioChatRunLocalEntry[],
): void {
  const outboxEntries = entries.filter(isStudioChatLocalEntryOwnedByOutbox)
  if (typeof window === "undefined" || outboxEntries.length === 0) return
  const nextEntries = dedupeStudioChatLocalEntries([
    ...readStoredStudioChatLocalEntries(workspaceId, conversationId),
    ...outboxEntries,
  ]).filter(isStudioChatLocalEntryOwnedByOutbox).slice(-40)
  try {
    window.localStorage.setItem(
      getStudioChatLocalEntriesStorageKey(workspaceId, conversationId),
      JSON.stringify(nextEntries),
    )
  } catch {
    // Persisted local chat history is best-effort; the live chat state already has the entries.
  }
}

export function removeStoredStudioChatLocalEntriesByRunId(
  workspaceId: string,
  conversationId: string,
  runId: string,
): void {
  if (typeof window === "undefined") return
  const normalizedRunId = runId.trim()
  if (!normalizedRunId) return
  const storageKey = getStudioChatLocalEntriesStorageKey(workspaceId, conversationId)
  const nextEntries = readStoredStudioChatLocalEntries(workspaceId, conversationId)
    .filter((entry) => entry.runId !== normalizedRunId)
  try {
    if (nextEntries.length === 0) {
      window.localStorage.removeItem(storageKey)
      return
    }
    window.localStorage.setItem(storageKey, JSON.stringify(nextEntries))
  } catch {
    // The in-memory chat state and server ledger remain authoritative.
  }
}

export async function persistStudioChatLocalEntries(
  workspaceId: string,
  conversationId: string,
  entries: StudioChatRunLocalEntry[],
  requiredSettledIds?: readonly string[],
): Promise<boolean> {
  appendStoredStudioChatLocalEntries(workspaceId, conversationId, entries)
  const sync = await syncStudioChatLocalEntriesWithServer(workspaceId, conversationId, entries)
  removeStoredStudioChatLocalEntriesByIds(workspaceId, conversationId, [...sync.settledIds, ...sync.rejectedIds])
  // A permanently refused row clears the outbox, but cannot authorize replacing history.
  if (sync.pendingIds.length > 0) return false
  if (requiredSettledIds === undefined) return true
  return requiredSettledIds.length > 0 && requiredSettledIds.every((id) =>
    sync.settledIds.includes(id) && !sync.rejectedIds.includes(id))
}

export async function deleteStudioChatTurn(workspaceId: string, conversationId: string, runId: string): Promise<boolean> {
  try {
    const { path, method } = codevalancheWorkspaceConversationMessagesRequests.DELETE(workspaceId, conversationId)
    const response = await requestRouteWithin(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId }),
    })
    return response.ok
  } catch {
    return false
  }
}

export async function migrateStoredStudioChatLocalEntries(
  workspaceId: string,
  conversationId: string,
  storedEntries: StudioChatRunLocalEntry[],
): Promise<void> {
  if (typeof window === "undefined" || storedEntries.length === 0) return
  // Older builds could leave mirrors of native-owned messages here.
  removeStoredStudioChatLocalEntriesByIds(workspaceId, conversationId, storedEntries
    .filter((entry) => !isStudioChatLocalEntryOwnedByOutbox(entry)).map((entry) => entry.id))
  const entries = storedEntries.filter(isStudioChatLocalEntryOwnedByOutbox)
  const signature = buildStudioChatLocalEntriesMigrationSignature(entries)
  if (!signature) return
  const storageKey = getStudioChatLocalEntriesMigrationStorageKey(workspaceId, conversationId)
  try {
    // The pre-rename marker counts: without it an upgraded profile would
    // re-post entries the server already accepted before the rename.
    const marker = readRenamedWebStorageValue({
      storage: resolveCodevalancheWindowWebStorage(),
      key: storageKey,
      validate: (raw) => raw || null,
    })
    if (marker === signature) {
      removeStoredStudioChatLocalEntriesByIds(
        workspaceId,
        conversationId,
        entries.map((entry) => entry.id),
      )
      return
    }
  } catch {
    return
  }
  const sync = await syncStudioChatLocalEntriesWithServer(workspaceId, conversationId, entries)
  removeStoredStudioChatLocalEntriesByIds(workspaceId, conversationId, [...sync.settledIds, ...sync.rejectedIds])
  // Only what the server did not answer waits for the next open.
  if (sync.pendingIds.length > 0) return
  try {
    window.localStorage.setItem(storageKey, signature)
  } catch {
    // The server-side migration already succeeded; the marker only avoids retry noise.
  }
}

/** #105: what became of each outbox entry sent to the server. */
type StudioChatLocalEntriesSync = {
  /** Accepted, owned by the runtime or Send, or empty. */
  settledIds: string[]
  /** Refused for the row itself (400/413 when sent alone): it can never be accepted, so it is not retried. */
  rejectedIds: string[]
  /** Not answered (no connection, a server or session failure): kept for the next open. */
  pendingIds: string[]
}

async function syncStudioChatLocalEntriesWithServer(
  workspaceId: string,
  conversationId: string,
  entries: StudioChatRunLocalEntry[],
): Promise<StudioChatLocalEntriesSync> {
  const sync: StudioChatLocalEntriesSync = { settledIds: [], rejectedIds: [], pendingIds: [] }
  const sendable: StudioChatRunLocalEntry[] = []
  for (const entry of entries) {
    if (!isStudioChatLocalEntryOwnedByOutbox(entry) || entry.body.trim().length === 0) sync.settledIds.push(entry.id)
    else sendable.push(entry)
  }
  for (let index = 0; index < sendable.length; index += 20) {
    const batch = sendable.slice(index, index + 20)
    const answer = await postStudioChatLocalEntriesBatch(workspaceId, conversationId, batch)
    if (answer === "accepted") {
      sync.settledIds.push(...batch.map((entry) => entry.id))
      continue
    }
    if (answer === "unanswered") {
      sync.pendingIds.push(...sendable.slice(index).map((entry) => entry.id))
      return sync
    }
    // The route refuses a request for any one of its rows. Each row goes alone,
    // once, so a row it will never take cannot hold back the others.
    for (const [position, entry] of batch.entries()) {
      const alone = batch.length === 1 ? answer : await postStudioChatLocalEntriesBatch(workspaceId, conversationId, [entry])
      if (alone === "unanswered") {
        sync.pendingIds.push(...sendable.slice(index + position).map((pending) => pending.id))
        return sync
      }
      ;(alone === "accepted" ? sync.settledIds : sync.rejectedIds).push(entry.id)
    }
  }
  return sync
}

async function postStudioChatLocalEntriesBatch(
  workspaceId: string,
  conversationId: string,
  batch: StudioChatRunLocalEntry[],
): Promise<"accepted" | "refused" | "unanswered"> {
  try {
    const { path, method } = codevalancheWorkspaceConversationMessagesRequests.POST(workspaceId, conversationId)
    const response = await requestRouteWithin(
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: batch.map((entry) => ({
            id: entry.id,
            role: entry.role,
            title: entry.title,
            body: entry.body,
            createdAt: entry.createdAt,
            ...("modelChoice" in entry && isCodevalancheAgentDefaultRunChoice(entry.modelChoice) ? { modelChoice: entry.modelChoice, effectiveModelId: null } : { modelId: entry.modelId }),
            runId: entry.runId || null,
            ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
            ...readStudioChatLocalEntryAnnotations(entry),
          })),
        }),
      },
    )
    if (response.ok) return "accepted"
    // 400 is the route's schema refusal, 413 a body too large: the same rows get the same answer.
    return response.status === 400 || response.status === 413 ? "refused" : "unanswered"
  } catch {
    // Local storage remains a short-term cache when the server ledger cannot be reached.
    return "unanswered"
  }
}

/**
 * #86/#90/#75: what the server row keeps of how the entry was shown. A Studio
 * annotation row (the usage-limit notice, "Continued after your answer") keeps
 * its label and its end; an answer steered messages cut keeps where they cut it.
 * A live status ("Waiting for your answer") is the run's, never a row's.
 */
function readStudioChatLocalEntryAnnotations(entry: StudioChatRunLocalEntry): {
  statusLabel?: string
  status?: "done" | "error"
  steerSegments?: Array<{ steerMessageId: string; at: number }>
  steerSegmentLead?: string
} {
  const statusLabel = entry.statusLabel?.trim().slice(0, 120)
  const labelled = statusLabel && (entry.status === "done" || entry.status === "error")
  const marks = entry.role === "assistant"
    ? (entry.steerSegments ?? []).filter((mark) => mark.steerMessageId.length > 0 && mark.steerMessageId.length <= 400
      && Number.isSafeInteger(mark.at) && mark.at >= 0).slice(0, 200)
    : []
  return {
    ...(labelled ? { statusLabel, status: entry.status as "done" | "error" } : {}),
    ...(marks.length > 0
      ? {
        steerSegments: marks.map(({ steerMessageId, at }) => ({ steerMessageId, at })),
        ...(entry.steerSegmentLead ? { steerSegmentLead: entry.steerSegmentLead } : {}),
      }
      : {}),
  }
}

function buildStudioChatLocalEntriesMigrationSignature(entries: StudioChatRunLocalEntry[]): string | null {
  const persistableEntries = entries.filter((entry) => entry.body.trim().length > 0)
  if (persistableEntries.length === 0) return null
  const lastEntry = persistableEntries[persistableEntries.length - 1]
  return `${persistableEntries.length}:${lastEntry.id}:${lastEntry.createdAt}`
}

function dedupeStudioChatLocalEntries(entries: StudioChatRunLocalEntry[]): StudioChatRunLocalEntry[] {
  const byId = new Map<string, StudioChatRunLocalEntry>()
  for (const entry of entries) {
    byId.set(entry.id, entry)
  }
  return Array.from(byId.values())
}

function parseStoredStudioChatLocalEntry(value: unknown): StudioChatRunLocalEntry | null {
  const entry = value as Partial<StudioChatRunLocalEntry> | null
  if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return null
  if (entry.role !== "user" && entry.role !== "assistant") return null
  if (typeof entry.body !== "string" || typeof entry.createdAt !== "string") return null
  let modelChoice: ReturnType<typeof readCodevalancheAgentDefaultRunSelection> = null
  try { modelChoice = readCodevalancheAgentDefaultRunSelection(entry) } catch { return null }
  return {
    id: entry.id,
    role: entry.role,
    title: typeof entry.title === "string" ? entry.title : entry.role === "user" ? "You" : "Assistant",
    body: entry.body,
    createdAt: entry.createdAt,
    ...(modelChoice ? { modelChoice } : { modelId: typeof entry.modelId === "string" ? entry.modelId : "" }),
    runId: typeof entry.runId === "string" ? entry.runId : null,
    status: isCodevalancheStudioAgentLiveStatus(entry.status) ? entry.status : undefined,
    statusLabel: typeof entry.statusLabel === "string" ? entry.statusLabel : undefined,
    errorMessage: typeof entry.errorMessage === "string" ? entry.errorMessage : undefined,
    assistantTechnicalStatus: isCodevalancheDesktopAssistantTechnicalStatus(entry.assistantTechnicalStatus)
      ? entry.assistantTechnicalStatus
      : undefined,
    // #75: an answer waiting in the outbox keeps where steered messages cut it.
    ...(Array.isArray(entry.steerSegments) && entry.steerSegments.length > 0
      ? {
        steerSegments: entry.steerSegments.filter((mark) => typeof mark?.steerMessageId === "string" && Number.isSafeInteger(mark.at))
          .map((mark) => ({ steerMessageId: mark.steerMessageId, at: mark.at })),
        ...(typeof entry.steerSegmentLead === "string" ? { steerSegmentLead: entry.steerSegmentLead } : {}),
      }
      : {}),
  }
}

export function removeStoredStudioChatLocalEntriesByIds(
  workspaceId: string,
  conversationId: string,
  entryIds: readonly string[],
): void {
  if (typeof window === "undefined") return
  const acceptedIds = new Set(entryIds.map((id) => id.trim()).filter(Boolean))
  if (acceptedIds.size === 0) return
  const storageKey = getStudioChatLocalEntriesStorageKey(workspaceId, conversationId)
  const nextEntries = readStoredStudioChatLocalEntries(workspaceId, conversationId)
    .filter((entry) => !acceptedIds.has(entry.id))
  try {
    if (nextEntries.length === 0) {
      window.localStorage.removeItem(storageKey)
      return
    }
    window.localStorage.setItem(storageKey, JSON.stringify(nextEntries))
  } catch {
    // A failed cleanup can only cause another idempotent server append attempt.
  }
}

function isCodevalancheStudioAgentLiveStatus(value: unknown): value is StudioChatRunLocalEntry["status"] {
  return value === "thinking" ||
    value === "responding" ||
    value === "running_tool" ||
    value === "awaiting_approval" ||
    value === "done" ||
    value === "error"
}

function normalizeStoredStudioChatAssistantBody(entry: StudioChatRunLocalEntry): StudioChatRunLocalEntry {
  if (entry.role !== "assistant") return entry
  const body = entry.body
  if (!isTechnicalCodevalancheDesktopAssistantBody(body)) return entry
  return {
    ...entry,
    body: buildReadableCodevalancheDesktopAssistantBody(body, entry.assistantTechnicalStatus),
  }
}

function isTechnicalCodevalancheDesktopAssistantBody(body: string): boolean {
  return [
    "generated a workspace diff",
    "Recent agent events:",
    "Evidence captured:",
    "Tool output:",
    "Tool exited:",
    "Tool resolved:",
    "Codex usage:",
    "Run:",
  ].some((needle) => body.includes(needle))
}

export function buildReadableCodevalancheDesktopAssistantBody(
  body: string,
  statusHint?: ReturnType<typeof readCodevalancheDesktopAssistantTechnicalStatus>,
): string {
  const changedFiles = extractCodevalancheDesktopAssistantBodyField(body, "Changed files")
  const status = formatCodevalancheDesktopAssistantTechnicalStatus(statusHint ?? readCodevalancheDesktopAssistantTechnicalStatus(body))
  return [
    formatCodevalancheRunStatusCopy("studio.runStatus.workedOnRequest"),
    changedFiles
      ? formatCodevalancheRunStatusCopy("studio.runStatus.filesTouched", { files: changedFiles })
      : "",
    status,
  ].filter(Boolean).join("\n")
}

function readCodevalancheDesktopAssistantTechnicalStatus(
  body: string,
): "applied" | "rejected" | "failed" | null {
  const status = extractCodevalancheDesktopAssistantBodyField(body, "Status")?.toLowerCase()
  if (status === "applied" || status === "rejected" || status === "failed") return status
  return null
}

function isCodevalancheDesktopAssistantTechnicalStatus(
  value: unknown,
): value is NonNullable<StudioChatRunLocalEntry["assistantTechnicalStatus"]> {
  return value === "applied" || value === "rejected" || value === "failed"
}

function formatCodevalancheDesktopAssistantTechnicalStatus(
  status: ReturnType<typeof readCodevalancheDesktopAssistantTechnicalStatus>,
): string {
  return formatCodevalancheRunTechnicalStatusCopy(status)
}

function extractCodevalancheDesktopAssistantBodyField(body: string, label: string): string | null {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`^${escapedLabel}:\\s*(.+)$`, "m").exec(body)
  return match?.[1]?.trim().replace(/\.$/, "") || null
}
