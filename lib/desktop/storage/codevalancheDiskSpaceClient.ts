/**
 * n10 H2.5: Settings > App Archive > Disk space (owner's decision, 15 Nov
 * 2026). The renderer's side of `/api/codevalanche-desktop/storage/space`:
 * GET measures three rows (old Undo snapshots, journals, working copies) and
 * deletes nothing; POST `{row, revision?}` is the owner's second press of "Delete" on
 * that row. Nothing is deleted on its own.
 */

import { studioRequest, type StudioRequestFetch } from "../../client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

import {
  diskRead, diskReport, diskRowId, diskRequest, diskCleared, diskRefusal, diskPost, storageFailure,
  type DiskReport, type DiskRow, type DiskCleared, type StorageFailure,
} from "../../generated/contracts/workspace-routes/settings-reads.ts"
const ENDPOINT = codevalancheRoutePath(diskRead.path)

export type CodevalancheDiskSpaceRowId = DiskRow["id"]
export type CodevalancheDiskSpaceRow = DiskRow
export type CodevalancheDiskSpaceReport = DiskReport & {
  readonly cleared?: DiskCleared
}

function parseCodevalancheDiskSpaceReport(page: DiskReport): CodevalancheDiskSpaceReport | null {
  const rows = diskRowId.options.flatMap(id => {
    const row = page.rows.find(entry => entry.id === id)
    if (!row) return []
    const reclaimableBytes = id === "worktrees" && !row.revision ? 0 : Math.min(row.reclaimableBytes, row.bytes)
    return [{ ...row, reclaimableBytes }]
  })
  if (rows.length !== diskRowId.options.length) return null
  return { rows }
}

// The renderer's one request door (studioRequest): same-origin and an answer
// that never throws. No time limit (RV5 C1): measuring and freeing working
// copies can take longer than 15 s, and a cut answer would hide the section
// or say "Couldn't finish deleting" while the shell is still deleting.
export async function readCodevalancheDiskSpace(fetchImpl?: StudioRequestFetch): Promise<CodevalancheDiskSpaceReport | StorageFailure> {
  const answer = await studioRequest(ENDPOINT, { method: diskRead.method, cache: "no-store", credentials: "same-origin", timeoutMs: null, fetchImpl })
  if (!answer.ok || answer.status !== diskRead.status) return storageFailure(answer.status, answer.body)
  const page = diskReport.safeParse(answer.body).data
  return (page && parseCodevalancheDiskSpaceReport(page)) ?? { kind: "invalid" }
}

/** The shell kept every working copy: the list changed since it was read, or each copy was in use. */
type CodevalancheDiskSpaceCopiesKept = { readonly kept: true; readonly kind: "refused" }

/** Only after the owner's second press on that row. */
export async function clearCodevalancheDiskSpaceRow(row: CodevalancheDiskSpaceRowId, fetchImpl?: StudioRequestFetch,
  revision?: string): Promise<CodevalancheDiskSpaceReport | StorageFailure | CodevalancheDiskSpaceCopiesKept> {
  const request = diskRequest.safeParse(row === "worktrees" ? { row, revision } : { row }).data
  if (!request || (row === "worktrees" && !request.revision)) return { kind: "invalid" }
  const answer = await studioRequest(ENDPOINT, {
    method: diskPost.method, cache: "no-store", credentials: "same-origin", timeoutMs: null, json: request, fetchImpl,
  })
  if (!answer.ok) {
    const reply = diskRefusal.safeParse(answer.body).data
    if (reply?.error === diskPost.kept.error) {
      return answer.status === diskPost.kept.status && row === "worktrees"
        ? { kind: "refused", kept: true } : { kind: "invalid" }
    }
    if (reply?.error === diskPost.unknown.error && answer.status !== diskPost.unknown.status) return { kind: "invalid" }
    return storageFailure(answer.status, answer.body)
  }
  const page = answer.status === diskPost.status ? diskCleared.safeParse(answer.body).data : undefined
  if (!page || page.row !== row) return { kind: "invalid" }
  const report = parseCodevalancheDiskSpaceReport(page)
  return report ? { ...report, cleared: { row, freedBytes: page.freedBytes } } : { kind: "invalid" }
}
