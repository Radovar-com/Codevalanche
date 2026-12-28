import { z } from "zod"
import { fileReply } from "../../generated/contracts/workspace-routes/file-snapshot-replies.ts"
import {
  FOLDER_GROUP_KINDS, FOLDER_LIST_LIMIT, FOLDER_PATH_KEY, FOLDER_PATH_SCALARS,
} from "../../generated/contracts/wire-constants/wire-constants.ts"

const { DesktopFolders, FolderRefusal, FolderQueryInvalid } = fileReply
const fields = DesktopFolders.body.shape
const text = (value: string) => value.length > 0 && !value.includes("\0")
const entry = fields.entries.element.refine(row => text(row.name) && text(row.path))
// Older hosts omitted the heading. Read rows separately so one damaged entry
// does not erase the other folders in the same listing.
const listing = DesktopFolders.body.extend({
  path: fields.path.refine(text),
  entries: z.array(z.unknown()).max(FOLDER_LIST_LIMIT),
  parentPath: fields.parentPath.refine(path => path === null || text(path)).optional().catch(undefined),
  groupKind: fields.groupKind.pipe(z.enum(FOLDER_GROUP_KINDS)).optional().catch(undefined),
  reason: z.never().optional(), error: z.never().optional(),
  message: FolderRefusal.body.shape.message.optional().catch(undefined),
})

export function folderListingRequest(target: string | null) {
  if (target && Array.from(target).length > FOLDER_PATH_SCALARS) return null
  return {
    method: DesktopFolders.method,
    query: target ? "?" + FOLDER_PATH_KEY + "=" + encodeURIComponent(target) : "",
  }
}

export function readFolderListing(value: unknown, status?: number) {
  if (status === 404 || status === 405 || status === 501) {
    return { ok: false as const, kind: "unavailable" as const, message: undefined }
  }
  const malformed = { ok: false as const, kind: "malformed" as const, message: undefined }
  if (status === undefined || status === FolderRefusal.status) {
    const refusal = FolderRefusal.body.safeParse(value).data
    if (refusal) return { ...refusal, kind: "refused" as const }
  }
  if (status === FolderQueryInvalid.status && FolderQueryInvalid.body.safeParse(value).success) {
    return { ok: false as const, kind: "refused" as const, message: undefined }
  }
  if (status !== undefined && status !== DesktopFolders.status) return malformed
  const payload = listing.safeParse(value).data
  if (!payload) return malformed
  const entries = payload.entries.flatMap(raw => {
    const row = entry.safeParse(raw).data
    return row ? [row] : []
  })
  if (payload.entries.length && !entries.length) return malformed
  return { ...payload, entries, incomplete: entries.length !== payload.entries.length }
}

export type FolderListing = Extract<ReturnType<typeof readFolderListing>, { ok: true }>
