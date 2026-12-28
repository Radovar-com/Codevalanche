import { ARCHIVE_CATALOG_PAGE, ARCHIVE_CATALOG_RESTART } from "../../generated/contracts/wire-constants/wire-constants.ts"
import { archiveImport, CatalogEntry, Reference } from "../../generated/contracts/import-source/archive-import.ts"
import type { ConversationHttpReplies } from "../../generated/contracts/workspace-routes/conversation-http.ts"
import { conversationEntryRow, conversationOriginRow } from "../../generated/contracts/workspace-routes/conversation-rows.ts"
import { z } from "zod"
import { keepExtras } from "../../core/keepExtras.ts"
import { unknownRows } from "../../core/replyRows.ts"
import { truncateCodevalancheText } from "../text/codevalancheTextBoundary.ts"

const id = z.string().refine(value => value.trim().length > 0)
const ref = Reference.refine(row => row.workspaceId.trim().length > 0 && row.conversationId.trim().length > 0)
type Ref = z.infer<typeof ref>
const archiveSuccess = z.object({ ok: z.literal(true), error: z.never().optional(), errorCode: z.never().optional() })
const archiveFailure = z.object({ error: z.string().optional(), errorCode: z.string().optional() })
const catalogPage = archiveImport.ArchiveCatalog.response.extend({
  error: z.never().optional(), errorCode: z.never().optional(),
  entries: unknownRows.max(ARCHIVE_CATALOG_PAGE), failedWorkspaceIds: unknownRows,
}).refine(row => row.nextCursor === null || row.nextCursor.trim().length > 0)
const archivedIdentity = z.object({ workspace: z.object({ id }) })
// The archive repeats the saved row of a conversation. Each of these has its own reader.
const kept = {
  lastReplyRecap: z.unknown().optional(), archiveRecord: z.unknown().optional(), projectlessTaskBinding: z.unknown().optional(),
} satisfies Partial<Record<keyof ConversationHttpReplies["list_full"]["body"]["conversations"][number], z.ZodType>>
const archivedRow = keepExtras(CatalogEntry.extend({
  workspace: keepExtras(CatalogEntry.shape.workspace.extend({
    id, name: z.string(), rootDir: z.string(), removedFromRegistry: z.boolean(),
  })),
  conversation: keepExtras(CatalogEntry.shape.conversation.extend({
    id, workspaceId: id, title: z.string(), archived: z.literal(true),
    createdAt: z.string().optional(), updatedAt: id, ...kept,
  })),
  fileNames: unknownRows.transform(items => items.filter((name): name is string => typeof name === "string")).optional().catch(undefined),
}))

export type ArchivedConversation = z.infer<typeof archivedRow> & { excerpt?: string }

export function readArchivePage(value: unknown) {
  if (archiveFailure.safeParse(value).data?.errorCode === ARCHIVE_CATALOG_RESTART) return "restart"
  const body = catalogPage.safeParse(value).data
  if (!body) return null
  const entries: ArchivedConversation[] = []
  const failedWorkspaceIds = new Set<string>()
  for (const raw of body.failedWorkspaceIds) {
    const key = id.safeParse(raw).data
    if (key) failedWorkspaceIds.add(key)
  }
  for (const raw of body.entries) {
    const row: ArchivedConversation | undefined = archivedRow.safeParse(raw).data
    if (!row || row.workspace.id !== row.conversation.workspaceId) {
      const key = archivedIdentity.safeParse(raw).data?.workspace.id
      if (key) failedWorkspaceIds.add(key)
      continue
    }
    delete row.excerpt
    entries.push(row)
  }
  if (body.entries.length && !entries.length && !failedWorkspaceIds.size) return null
  return { entries, failedWorkspaceIds, nextCursor: body.nextCursor }
}

const ack = archiveSuccess.extend({
  conversation: keepExtras(z.object({
    id, archived: z.boolean(), workspaceId: id.optional(), title: z.string().optional(),
    createdAt: z.string().optional(), updatedAt: id.optional(), pinned: z.boolean().optional(),
  })),
})
export type ArchiveAcknowledgement = z.infer<typeof ack>["conversation"]

export function readArchiveAcknowledgement(value: unknown, expected: Ref, archived: boolean): {
  conversation?: ArchiveAcknowledgement
  error?: string
} {
  const row = ack.safeParse(value).data?.conversation
  const error = archiveFailure.safeParse(value).data?.error
  if (!row || error || row.id !== expected.conversationId || row.archived !== archived ||
      (row.workspaceId !== undefined && row.workspaceId !== expected.workspaceId)) return { error }
  return { conversation: row }
}

const removed = archiveImport.ArchiveDelete.response.extend({
  error: z.never().optional(), errorCode: z.never().optional(), deleted: unknownRows, failed: unknownRows.optional(),
})
const archiveRefusal = ref.safeExtend({ reason: z.unknown().optional() })
export const archiveRefKey = ({ workspaceId, conversationId }: Ref) => JSON.stringify([workspaceId, conversationId])

export function readArchiveDeleted(value: unknown, refs: readonly Ref[]) {
  const body = removed.safeParse(value).data
  if (!body) return null
  const requested = new Set(refs.map(archiveRefKey))
  const failed = new Map<string, unknown>()
  for (const raw of body.failed ?? []) {
    const parsed = archiveRefusal.safeParse(raw).data
    if (parsed) failed.set(archiveRefKey(parsed), parsed.reason)
  }
  const deleted: Ref[] = []
  for (const raw of body.deleted) {
    const item = ref.safeParse(raw).data
    if (!item) continue
    const key = archiveRefKey(item)
    if (requested.delete(key) && !failed.has(key)) deleted.push(item)
  }
  return { deleted, failed }
}

const excerpt = archiveSuccess.extend({
  slice: z.object({
    selectedConversationId: id, selectedConversationArchived: z.literal(true),
    conversationReport: z.object({ workspaceId: id, entries: unknownRows.max(2) }),
  }),
})
const row = conversationEntryRow.shape
const message = conversationEntryRow.pick({ origin: true, id: true, kind: true, body: true }).extend({
  origin: conversationOriginRow.pick({ taskId: true }).extend({ taskId: id }),
  id: row.id.startsWith("message:"), kind: row.kind.extract(["user", "agent"]),
})

export function readArchiveExcerpt(value: unknown, expected: Ref) {
  const slice = excerpt.safeParse(value).data?.slice
  if (!slice || slice.selectedConversationId !== expected.conversationId ||
      slice.conversationReport.workspaceId !== expected.workspaceId) return null
  for (const raw of slice.conversationReport.entries) {
    const entry = message.safeParse(raw).data
    if (!entry || entry.origin.taskId !== expected.conversationId) continue
    const text = truncateCodevalancheText(entry.body, 1024).replace(/\s+/gu, " ").trim()
    if (text) return Array.from(text).slice(0, 160).join("")
  }
  return null
}
