import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import type { CodevalancheWorkspaceConversationSlicePayload } from "@/lib/codevalanche/workspace/workspaceConversationSliceTypes"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()
// Relative and extensioned, because `node --test` imports this module directly
// and has no `@/` alias. Type-only imports above stay on the alias: they are
// stripped before anything has to resolve them.
import { normalizeWorkspaceConversationArchiveRecord } from "../../../../lib/codevalanche/workspace/workspaceConversationArchiveRecord.ts"
import { normalizeCodevalancheProjectlessTaskBinding } from "../../../../lib/codevalanche/workspace/workspaceProjectlessTaskBinding.ts"
import { forgetDeletedConversationComposerDrafts } from "../../_components/containers/studioComposerDraftStorage.ts"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import type {
  CodevalancheArchiveSweepEntry,
  CodevalancheArchiveSweepOutcome,
} from "@/lib/desktop/automations/index.ts"
import type { CodevalancheAppArchiveSource } from "./codevalancheAppArchiveGroupingModel"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
export type CodevalancheAppArchiveEntry = {
  readonly workspace: CodevalancheWorkspaceSummary & { readonly removedFromRegistry: boolean }
  readonly conversation: CodevalancheWorkspaceConversationSummary
  readonly fileNames?: readonly string[]
  /** Transient, populated on demand for a namesake without a saved recap. */
  readonly excerpt?: string
}

export type CodevalancheAppArchiveLoadResult = {
  readonly entries: CodevalancheAppArchiveEntry[]
  readonly failedWorkspaceIds: string[]
}

type ArchiveFetch = typeof fetch

/** Mirrors the deletion route's refusal reasons; anything else is "unknown". */
const ARCHIVE_DELETE_REFUSAL_REASONS = ["changed", "running", "forbidden", "error"] as const
type CodevalancheAppArchiveDeleteRefusalReason = (typeof ARCHIVE_DELETE_REFUSAL_REASONS)[number]
export type CodevalancheAppArchiveDeleteFailure = CodevalancheAppArchiveUnarchiveRef & {
  readonly reason?: CodevalancheAppArchiveDeleteRefusalReason
}

export async function deleteCodevalancheAppArchiveEntries(
  projectId: string,
  refs: readonly CodevalancheAppArchiveUnarchiveRef[],
  fetchImpl: ArchiveFetch = requestRouteWithin,
): Promise<{ deleted: CodevalancheAppArchiveUnarchiveRef[]; failed: CodevalancheAppArchiveDeleteFailure[] }> {
  try {
    const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/archive/conversations/delete"), {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, conversationIds: refs }),
    })
    const body = await response.json() as { ok?: boolean; deleted?: CodevalancheAppArchiveUnarchiveRef[]; failed?: unknown }
    if (!response.ok || body.ok !== true || !Array.isArray(body.deleted)) throw new CodevalancheSettingsError("archive_delete_failed")
    const requested = new Set(refs.map((ref) => `${ref.workspaceId}:${ref.conversationId}`))
    const deleted = body.deleted.filter((ref) => requested.has(`${ref.workspaceId}:${ref.conversationId}`))
    const deletedKeys = new Set(deleted.map((ref) => `${ref.workspaceId}:${ref.conversationId}`))
    for (const ref of deleted) forgetDeletedConversationComposerDrafts(ref.workspaceId, ref.conversationId)
    const reasons = new Map<string, CodevalancheAppArchiveDeleteRefusalReason>()
    for (const entry of Array.isArray(body.failed) ? body.failed as unknown[] : []) {
      const raw = entry as { workspaceId?: unknown; conversationId?: unknown; reason?: unknown } | null
      const reason = ARCHIVE_DELETE_REFUSAL_REASONS.find((known) => known === raw?.reason)
      if (reason) reasons.set(`${String(raw?.workspaceId)}:${String(raw?.conversationId)}`, reason)
    }
    return {
      deleted,
      failed: refs
        .filter((ref) => !deletedKeys.has(`${ref.workspaceId}:${ref.conversationId}`))
        .map((ref) => {
          const reason = reasons.get(`${ref.workspaceId}:${ref.conversationId}`)
          return reason ? { ...ref, reason } : ref
        }),
    }
  } catch { return { deleted: [], failed: [...refs] } }
}

class ArchiveCatalogRestartRequiredError extends Error {}

export async function loadCodevalancheAppArchive(
  _workspaces: readonly CodevalancheWorkspaceSummary[],
  fetchImpl: ArchiveFetch = requestRouteWithin,
): Promise<CodevalancheAppArchiveLoadResult> {
  for (let restartAttempt = 0; restartAttempt < 2; restartAttempt += 1) {
    try {
      return await loadCodevalancheAppArchiveSnapshot(fetchImpl)
    } catch (error) {
      if (!(error instanceof ArchiveCatalogRestartRequiredError) || restartAttempt === 1) throw error
    }
  }
  throw new CodevalancheSettingsError("archive_load_failed")
}

async function loadCodevalancheAppArchiveSnapshot(
  fetchImpl: ArchiveFetch,
): Promise<CodevalancheAppArchiveLoadResult> {
  const entries: CodevalancheAppArchiveEntry[] = []
  const failedWorkspaceIds = new Set<string>()
  const seenEntryKeys = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  do {
    const url = `${codevalancheRoutePath("/api/codevalanche-desktop/archive/conversations")}?limit=200&details=1${cursor
      ? `&cursor=${encodeURIComponent(cursor)}`
      : ""}`
    const response = await fetchImpl(url, { cache: "no-store" })
    const body = await response.json().catch(() => null) as {
      ok?: boolean
      entries?: CodevalancheAppArchiveEntry[]
      failedWorkspaceIds?: string[]
      nextCursor?: string | null
      errorCode?: string
    } | null
    if (body?.errorCode === "archive_catalog_restart_required") {
      throw new ArchiveCatalogRestartRequiredError()
    }
    if (!response.ok || body?.ok !== true || !Array.isArray(body.entries)
      || !Array.isArray(body.failedWorkspaceIds)
      || (body.nextCursor !== null && typeof body.nextCursor !== "string")) {
      throw new CodevalancheSettingsError("archive_load_failed")
    }
    for (const entry of body.entries) {
      const key = `${entry.workspace?.id ?? ""}:${entry.conversation?.id ?? ""}`
      if (!entry.workspace?.id || !entry.conversation?.id || seenEntryKeys.has(key)) continue
      seenEntryKeys.add(key)
      entries.push(entry)
    }
    for (const workspaceId of body.failedWorkspaceIds) {
      if (typeof workspaceId === "string" && workspaceId) failedWorkspaceIds.add(workspaceId)
    }
    cursor = body.nextCursor ?? null
    if (cursor) {
      if (seenCursors.has(cursor)) throw new CodevalancheSettingsError("archive_load_cursor_loop")
      seenCursors.add(cursor)
    }
  } while (cursor)

  return {
    entries: entries
      .sort((left, right) => right.conversation.updatedAt.localeCompare(left.conversation.updatedAt)),
    failedWorkspaceIds: [...failedWorkspaceIds],
  }
}

/**
 * Adapt loaded rows for the grouping model.
 *
 * The archive record is re-normalized here rather than trusted off the wire:
 * this is a browser reading JSON, and a row whose provenance is malformed must
 * degrade to "reason not recorded" instead of rendering `undefined` next to a
 * timestamp.
 */
export function projectCodevalancheAppArchiveSources(
  entries: readonly CodevalancheAppArchiveEntry[],
): readonly CodevalancheAppArchiveSource[] {
  return entries.map((entry) => ({
    workspaceId: entry.workspace.id,
    workspaceName: entry.workspace.name,
    workspaceRootDir: entry.workspace.rootDir,
    removedFromRegistry: entry.workspace.removedFromRegistry,
    conversationId: entry.conversation.id,
    title: entry.conversation.title,
    createdAt: entry.conversation.createdAt,
    recap: entry.excerpt || (typeof entry.conversation.lastReplyRecap === "string"
      ? entry.conversation.lastReplyRecap.replace(/\s+/gu, " ").trim() : ""),
    fileNames: Array.isArray(entry.fileNames)
      ? entry.fileNames.filter((name): name is string => typeof name === "string" && !!name.trim())
      : [],
    archiveRecord: normalizeWorkspaceConversationArchiveRecord(entry.conversation.archiveRecord),
    updatedAt: entry.conversation.updatedAt,
  }))
}

/**
 * Workspaces that are app-managed projectless task workspaces, from the
 * bindings the ledger stamped on the archived conversations themselves — never
 * from a workspace name: a project somebody called "Task: notes" must not land
 * in the Projectless group. The deletion route classifies with the same
 * evidence, so the group shown here is a scope it accepts.
 */
export function projectCodevalancheAppArchiveProjectlessWorkspaceIds(
  entries: readonly CodevalancheAppArchiveEntry[],
): readonly string[] {
  return entries.flatMap((entry) =>
    normalizeCodevalancheProjectlessTaskBinding(entry.conversation.projectlessTaskBinding)
      ? [entry.workspace.id]
      : [])
}

export async function unarchiveCodevalancheAppArchiveEntry(
  entry: CodevalancheAppArchiveEntry,
  fetchImpl: ArchiveFetch = requestRouteWithin,
): Promise<CodevalancheWorkspaceConversationSummary> {
  const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", entry.workspace.id, entry.conversation.id), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: false }),
  })
  const body = await response.json().catch(() => null) as { ok?: boolean; conversation?: CodevalancheWorkspaceConversationSummary } | null
  if (!response.ok || body?.ok !== true || !body.conversation || body.conversation.archived) throw new CodevalancheSettingsError("archive_restore_failed")
  announceCodevalancheAppArchiveRestored(body.conversation)
  return body.conversation
}

/**
 * Tells the open studio a conversation is back (exploratory QA, 20 Oct 2026).
 * The sidebar under the Settings dialog takes the restored row from the
 * event's `detail.conversation` (useCodevalancheStudioSidebarConversations.ts);
 * a bare event carried nothing, so the chat came back only with a later read.
 * The row's `updatedAt` is the unarchive's, so it sorts as the newest.
 */
function announceCodevalancheAppArchiveRestored(conversation: CodevalancheWorkspaceConversationSummary): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", { detail: { conversation } }))
}

export type CodevalancheAppArchiveUnarchiveRef = {
  readonly workspaceId: string
  readonly conversationId: string
}

/** Reuse the Studio page, only on an explicit click. Never use activity or another task's words. */
export async function readCodevalancheArchiveExcerpt(
  { workspaceId, conversationId }: CodevalancheAppArchiveUnarchiveRef,
  fetchImpl: ArchiveFetch = requestRouteWithin,
): Promise<string | null> {
  try {
    const url = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversation", workspaceId)
    const response = await fetchImpl(`${url}?slice=1&conversationId=${encodeURIComponent(conversationId)}&limit=2`, { cache: "no-store" })
    if (!response.ok) return null
    const { ok, slice } = await response.json() as { ok?: boolean; slice?: CodevalancheWorkspaceConversationSlicePayload }
    if (ok !== true || slice?.selectedConversationId !== conversationId || slice.selectedConversationArchived !== true
      || slice.conversationReport?.workspaceId !== workspaceId) return null
    const { entries } = slice.conversationReport
    if (!Array.isArray(entries) || entries.length > 2) return null
    for (const entry of entries) {
      if (entry?.origin?.taskId !== conversationId || !entry.id?.startsWith("message:")
        || (entry.kind !== "user" && entry.kind !== "agent") || typeof entry.body !== "string") continue
      const text = entry.body.slice(0, 1024).replace(/\s+/gu, " ").trim()
      if (text) return Array.from(text).slice(0, 160).join("")
    }
  } catch {
    // An unreadable chat does not invalidate the archive: it only has no preview.
    return null
  }
  return null
}

export type CodevalancheAppArchiveUnarchiveResult = {
  readonly restored: readonly CodevalancheAppArchiveUnarchiveRef[]
  readonly failed: readonly (CodevalancheAppArchiveUnarchiveRef & { readonly error: string })[]
}

/**
 * Unarchive several rows, ONE REQUEST AT A TIME AND ONE ROW AT A TIME.
 *
 * Sequential rather than parallel on purpose: the conversation ledger takes a
 * per-workspace mutation lock, so a fan-out would spend its time queued anyway,
 * and a partial failure in a fan-out leaves the caller unable to say which rows
 * moved. A row that fails is reported and the rest continue — the alternative,
 * aborting the batch, would leave the user with a half-restored selection and no
 * list of what is left.
 *
 */
export async function unarchiveCodevalancheAppArchiveEntries(
  refs: readonly CodevalancheAppArchiveUnarchiveRef[],
  fetchImpl: ArchiveFetch = requestRouteWithin,
): Promise<CodevalancheAppArchiveUnarchiveResult> {
  const restored: CodevalancheAppArchiveUnarchiveRef[] = []
  const failed: (CodevalancheAppArchiveUnarchiveRef & { error: string })[] = []
  for (const ref of refs) {
    try {
      const response = await fetchImpl(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", ref.workspaceId, ref.conversationId),
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ archived: false }),
        },
      )
      const body = await response.json().catch(() => null) as
        { ok?: boolean; error?: string; conversation?: CodevalancheWorkspaceConversationSummary } | null
      if (!response.ok || body?.ok !== true || !body.conversation || body.conversation.archived) {
        throw new CodevalancheSettingsError(body?.error || "archive_restore_failed")
      }
      restored.push(ref)
      announceCodevalancheAppArchiveRestored(body.conversation)
    } catch (error) {
      failed.push({ ...ref, error: error instanceof Error ? error.message : "archive_restore_failed" })
    }
  }
  return { restored, failed }
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/**
 * Candidates are NOT gathered here.
 *
 * `/api/codevalanche-desktop/archive/sweep-plan` builds the plan in the process
 * that can see live-run markers and automation ledgers, in one pass. A second,
 * weaker planner in the browser — assembling three fan-out reads taken at three
 * different moments — would produce a count nothing had ever been true of at
 * once, and the user would be asked to approve that number.
 */

/**
 * Archive the plan's rows, each carrying the fence its plan was built from.
 *
 * A row that moved since the plan was built comes back 409 and is reported as a
 * failure rather than archived anyway. That is the whole reason the fence is
 * threaded through: the plan may be minutes old by the time the user has read
 * the confirmation, and a message written in the meantime is exactly the
 * activity the threshold is supposed to respect.
 */
export async function applyCodevalancheArchiveSweep(
  entries: readonly CodevalancheArchiveSweepEntry[],
  fetchImpl: ArchiveFetch = requestRouteWithin,
): Promise<readonly CodevalancheArchiveSweepOutcome[]> {
  const outcomes: CodevalancheArchiveSweepOutcome[] = []
  for (const entry of entries) {
    try {
      const response = await fetchImpl(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", entry.workspaceId, entry.conversationId),
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            archived: true,
            archiveReason: "auto_inactive",
            archiveInactiveDays: entry.inactiveDays,
            archiveOriginProjectless: entry.projectless,
            expectedUpdatedAt: entry.expectedUpdatedAt,
          }),
        },
      )
      const body = await response.json().catch(() => null) as
        { ok?: boolean; error?: string; conversation?: CodevalancheWorkspaceConversationSummary } | null
      if (!response.ok || body?.ok !== true || body.conversation?.archived !== true) {
        throw new CodevalancheSettingsError(body?.error || "archive_sweep_failed")
      }
      outcomes.push({ entry, ok: true })
    } catch (error) {
      outcomes.push({
        entry,
        ok: false,
        error: error instanceof Error ? error.message : "archive_sweep_failed",
      })
    }
  }
  return outcomes
}
