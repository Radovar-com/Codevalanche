/**
 * Pure model for the "Archived threads" settings view.
 *
 * The defect this whole surface exists to prevent: an earlier retention pass
 * HID the threads it swept, and getting them back needed a migration that
 * rewrote an authoritative event log. Archival replaced hiding precisely
 * because an archived thread is still a thread the user can see and get back.
 *
 * So this model has one non-negotiable property: EVERY thread that carries an
 * `archivedAt` comes out in a group. Nothing is filtered away for being
 * malformed, undated, id-less, or unexpected. When a row cannot be restored,
 * it is still listed, and it says why -- an invisible row and a disabled row
 * look identical to code but nothing alike to a user trying to find their work.
 *
 * No React: this is data in, data out, so it stays testable under `node --test`
 * and the rendering surface cannot fork the rules.
 */

// Type-only import: it is erased before Node runs the file, so the "@/" alias
// never has to resolve at runtime and this model stays importable from tests.
import type { CodevalancheRetentionThread } from "@/lib/codevalanche/workspace/codevalancheThreadRetention.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"

type CodevalancheArchivedThreadGroupId =
  | "today"
  | "past-week"
  | "past-month"
  | "older"
  | "undated"

type CodevalancheArchivedThreadRestore =
  | { readonly kind: "restorable"; readonly label: string }
  | { readonly kind: "unavailable"; readonly label: string; readonly reason: string }

interface CodevalancheArchivedThreadRow {
  /**
   * Render key. Derived from the thread id when there is one and from the row's
   * position when there is not -- a row with no identity still has to be
   * listed, and two such rows must not collide into one.
   */
  readonly key: string
  readonly id: string
  readonly title: string
  readonly archivedAt: string | null
  readonly restore: CodevalancheArchivedThreadRestore
}

interface CodevalancheArchivedThreadGroup {
  readonly id: CodevalancheArchivedThreadGroupId
  readonly label: string
  readonly count: number
  readonly rows: readonly CodevalancheArchivedThreadRow[]
}

interface CodevalancheArchivedThreadsEmptyState {
  readonly title: string
  readonly body: string
}

interface CodevalancheArchivedThreadsModel {
  readonly groups: readonly CodevalancheArchivedThreadGroup[]
  readonly archivedCount: number
  readonly restorableCount: number
  /**
   * Non-null exactly when there is nothing to list. A settings panel that
   * renders an empty container instead of a sentence reads as a broken panel,
   * and the user's next move is to assume their threads were lost.
   */
  readonly emptyState: CodevalancheArchivedThreadsEmptyState | null
}

interface CodevalancheArchivedThreadsInput {
  readonly threads?: readonly CodevalancheRetentionThread[] | null | undefined
  readonly now?: Date | number | string | null | undefined
}

const DAY_MS = 24 * 60 * 60 * 1000

const GROUP_ORDER: readonly CodevalancheArchivedThreadGroupId[] = [
  "today",
  "past-week",
  "past-month",
  "older",
  "undated",
]

const GROUP_LABELS: Record<CodevalancheArchivedThreadGroupId, string> = {
  "today": "Today",
  "past-week": "Past week",
  "past-month": "Past month",
  "older": "Older",
  "undated": "No archive date",
}

export const CODEVALANCHE_ARCHIVED_THREADS_EMPTY_STATE: CodevalancheArchivedThreadsEmptyState = {
  title: "No archived threads",
  body:
    "Threads you archive stay here and can be restored at any time. Archiving never deletes a thread.",
}

export const CODEVALANCHE_ARCHIVED_THREAD_UNTITLED = "Untitled thread"

/**
 * What the composer says when the conversation on screen is archived.
 *
 * An archived conversation opens (D38) and everything in it is readable; only
 * a NEW prompt is refused, because sending one would silently revive a thread
 * the user filed away. The sentence names the way back, and the way back is one
 * click in the same sidebar the row was opened from.
 *
 * A KEY, NOT A SENTENCE. Everything else on that composer -- the placeholder,
 * the send button, the queue notice -- is translated, so an English sentence
 * here would be the one untranslated line on an otherwise Romanian or Japanese
 * surface, and it is the line that explains why the user cannot type. The
 * render site calls the translator; this file stays free of React and of any
 * runtime import from the localization client, so it is still loadable under
 * `node --test`.
 */
export const CODEVALANCHE_ARCHIVED_CONVERSATION_READ_ONLY_NOTICE_KEY =
  "studio.composer.archivedReadOnly" satisfies CodevalancheStudioLocaleKey

// Generic on purpose: narrowing to a bare `Record<string, unknown>` would ERASE
// the caller's own type, and every downstream use would then need a cast that
// silently re-admits the malformed value this guard exists to reject.
function isRecord<T>(value: T): value is T & Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readText(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toEpochMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  const text = readText(value)
  if (text === null) return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function groupIdFor(archivedAtMs: number | null, nowMs: number | null): CodevalancheArchivedThreadGroupId {
  // An unreadable date or an unusable clock buys a row a bucket, never a
  // deletion from the list.
  if (archivedAtMs === null || nowMs === null) return "undated"
  const ageMs = nowMs - archivedAtMs
  if (ageMs < DAY_MS) return "today"
  if (ageMs < 7 * DAY_MS) return "past-week"
  if (ageMs < 30 * DAY_MS) return "past-month"
  return "older"
}

function restoreAffordanceFor(thread: CodevalancheRetentionThread, id: string): CodevalancheArchivedThreadRestore {
  if (id.length === 0) {
    return {
      kind: "unavailable",
      label: "Restore",
      reason: "This thread has no id, so it cannot be addressed. It is listed so it is not lost.",
    }
  }
  if (readText(thread.deletedAt) !== null) {
    return {
      kind: "unavailable",
      label: "Restore",
      reason: "This thread was deleted, not archived. Deletion is not reversible from here.",
    }
  }
  // Archived is the DEFAULT restorable state. Every archived thread is one
  // click from being back, which is the entire difference between this design
  // and the retention pass that had to be undone by a migration.
  return { kind: "restorable", label: "Restore" }
}

/**
 * Build the archived-threads view. Input order does not matter; output order is
 * newest-archived first inside each group, then by title, then by key, so a
 * re-render with the same data produces the same list.
 */
export function buildCodevalancheArchivedThreadsModel(
  input: CodevalancheArchivedThreadsInput,
): CodevalancheArchivedThreadsModel {
  const safeInput: CodevalancheArchivedThreadsInput = isRecord(input) ? input : {}
  const threads = Array.isArray(safeInput.threads) ? safeInput.threads : []
  const nowMs = toEpochMs(safeInput.now)

  const rowsByGroup = new Map<CodevalancheArchivedThreadGroupId, CodevalancheArchivedThreadRow[]>()
  let restorableCount = 0

  for (const [position, thread] of threads.entries()) {
    if (!isRecord(thread)) continue
    const archivedAt = readText(thread.archivedAt)
    // The only filter in this model: a thread that was never archived belongs
    // to the normal thread list, not to this view.
    if (archivedAt === null) continue

    const id = readText(thread.id) ?? ""
    const row: CodevalancheArchivedThreadRow = {
      key: id.length > 0 ? id : "archived-row-" + position,
      id,
      title: readText(thread.title) ?? CODEVALANCHE_ARCHIVED_THREAD_UNTITLED,
      archivedAt,
      restore: restoreAffordanceFor(thread, id),
    }
    if (row.restore.kind === "restorable") restorableCount += 1
    const groupId = groupIdFor(toEpochMs(archivedAt), nowMs)
    const bucket = rowsByGroup.get(groupId) ?? []
    bucket.push(row)
    rowsByGroup.set(groupId, bucket)
  }

  const groups: CodevalancheArchivedThreadGroup[] = []
  let archivedCount = 0
  for (const groupId of GROUP_ORDER) {
    const rows = rowsByGroup.get(groupId)
    if (rows === undefined || rows.length === 0) continue
    rows.sort((left, right) => {
      const byArchivedAt = (right.archivedAt ?? "").localeCompare(left.archivedAt ?? "")
      if (byArchivedAt !== 0) return byArchivedAt
      const byTitle = left.title.localeCompare(right.title)
      return byTitle !== 0 ? byTitle : left.key.localeCompare(right.key)
    })
    archivedCount += rows.length
    groups.push({ id: groupId, label: GROUP_LABELS[groupId], count: rows.length, rows })
  }

  return {
    groups,
    archivedCount,
    restorableCount,
    emptyState: archivedCount === 0 ? CODEVALANCHE_ARCHIVED_THREADS_EMPTY_STATE : null,
  }
}

/**
 * Adapt the durable workspace-conversation ledger to the archive view model.
 *
 * Conversation storage deliberately has one recoverable `archived` bit rather
 * than a second thread store. Its `updatedAt` changes in the same atomic ledger
 * mutation that sets that bit, so for an archived conversation it is the
 * archive timestamp. Keeping this conversion here makes the UI use the exact
 * same grouping and restore affordance as the retention executor.
 */
export function buildCodevalancheArchivedConversationThreadsModel(input: {
  readonly conversations?: readonly CodevalancheWorkspaceConversationSummary[] | null | undefined
  readonly now?: Date | number | string | null | undefined
}): CodevalancheArchivedThreadsModel {
  const conversations = Array.isArray(input?.conversations) ? input.conversations : []
  return buildCodevalancheArchivedThreadsModel({
    threads: conversations.map((conversation) => ({
      id: conversation.id,
      title: conversation.title,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      archivedAt: conversation.archived ? conversation.updatedAt : null,
      deletedAt: conversation.deletedAt,
      pinned: conversation.pinned,
    })),
    now: input?.now,
  })
}

/**
 * The restore request a row produces. Returns null for a row that said it is
 * not restorable, so the affordance shown and the action taken cannot disagree.
 */
export function codevalancheArchivedThreadRestoreRequest(
  row: CodevalancheArchivedThreadRow,
): { readonly threadId: string } | null {
  if (!isRecord(row)) return null
  if (row.restore?.kind !== "restorable") return null
  const threadId = readText(row.id)
  return threadId === null ? null : { threadId }
}
