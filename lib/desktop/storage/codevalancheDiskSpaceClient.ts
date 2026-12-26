/**
 * n10 H2.5: Settings > App Archive > Disk space (owner's decision, 15 Nov
 * 2026). The renderer's side of `/api/codevalanche-desktop/storage/space`:
 * GET measures three rows (old Undo snapshots, journals, working copies) and
 * deletes nothing; POST `{row, revision?}` is the owner's second press of "Delete" on
 * that row. Nothing is deleted on its own.
 */

import { studioRequest, type StudioRequestFetch } from "../../client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

const ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/storage/space")

const CODEVALANCHE_DISK_SPACE_ROWS = ["undo", "journals", "worktrees"] as const
export type CodevalancheDiskSpaceRowId = typeof CODEVALANCHE_DISK_SPACE_ROWS[number]

export type CodevalancheDiskSpaceRow = {
  readonly id: CodevalancheDiskSpaceRowId
  readonly bytes: number
  /** What "Delete" would free now; 0 hides the button. */
  readonly reclaimableBytes: number
  readonly revision?: string
}

export type CodevalancheDiskSpaceReport = {
  readonly rows: readonly CodevalancheDiskSpaceRow[]
  /** After a delete: the row and the bytes it freed. */
  readonly cleared?: { readonly row: CodevalancheDiskSpaceRowId; readonly freedBytes: number }
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0
const isRow = (value: unknown): value is CodevalancheDiskSpaceRowId => typeof value === "string" && (CODEVALANCHE_DISK_SPACE_ROWS as readonly string[]).includes(value)

function parseCodevalancheDiskSpaceReport(value: unknown): CodevalancheDiskSpaceReport | null {
  if (!value || typeof value !== "object") return null
  const body = value as Record<string, unknown>
  if (body.ok !== true || !Array.isArray(body.rows)) return null
  const rows: CodevalancheDiskSpaceRow[] = []
  for (const raw of body.rows) {
    const row = raw as Record<string, unknown> | null
    if (!row || !isRow(row.id) || !isCount(row.bytes)) continue
    const revision = row.id === "worktrees" && typeof row.revision === "string" && /^[a-f0-9]{64}$/.test(row.revision)
      ? row.revision : undefined
    const free = isCount(row.reclaimableBytes) ? Math.min(row.reclaimableBytes, row.bytes) : 0
    rows.push({ id: row.id, bytes: row.bytes, reclaimableBytes: row.id === "worktrees" && !revision ? 0 : free, ...(revision ? { revision } : {}) })
  }
  rows.sort((a, b) => CODEVALANCHE_DISK_SPACE_ROWS.indexOf(a.id) - CODEVALANCHE_DISK_SPACE_ROWS.indexOf(b.id))
  const cleared = isRow(body.row) && isCount(body.freedBytes) ? { row: body.row, freedBytes: body.freedBytes } : undefined
  return cleared ? { rows, cleared } : { rows }
}

// The renderer's one request door (studioRequest): same-origin and an answer
// that never throws. No time limit (RV5 C1): measuring and freeing working
// copies can take longer than 15 s, and a cut answer would hide the section
// or say "Couldn't finish deleting" while the shell is still deleting.
export async function readCodevalancheDiskSpace(fetchImpl?: StudioRequestFetch): Promise<CodevalancheDiskSpaceReport | null> {
  const answer = await studioRequest(ENDPOINT, { method: "GET", cache: "no-store", credentials: "same-origin", timeoutMs: null, fetchImpl })
  return answer.ok ? parseCodevalancheDiskSpaceReport(answer.body) : null
}

/** The shell kept every working copy: the list changed since it was read, or each copy was in use. */
type CodevalancheDiskSpaceCopiesKept = { readonly kept: true }

/** Only after the owner's second press on that row. */
export async function clearCodevalancheDiskSpaceRow(row: CodevalancheDiskSpaceRowId, fetchImpl?: StudioRequestFetch, revision?: string): Promise<CodevalancheDiskSpaceReport | CodevalancheDiskSpaceCopiesKept | null> {
  if (row === "worktrees" && !revision) return null
  const answer = await studioRequest(ENDPOINT, { method: "POST", cache: "no-store", credentials: "same-origin", timeoutMs: null, json: row === "worktrees" ? { row, revision } : { row }, fetchImpl })
  if (answer.ok) return parseCodevalancheDiskSpaceReport(answer.body)
  const code = (answer.body as { error?: unknown } | null)?.error
  return code === "missions_copy_kept" ? { kept: true } : null
}
