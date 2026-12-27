import { ARCHIVE_REMOVED_BATCH as DELETE_BATCH } from "../../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { z } from "zod"
import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { acceptsArchiveImport, archiveImport, RemovedProject, UnlistedProject, ProjectFailure, type ArchiveImportInput } from "../../../../lib/generated/contracts/import-source/archive-import.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

/**
 * #94: projects removed from the list before "Delete project" existed still
 * hold their conversations, archive and app data. The App Archive lists them
 * and finishes their deletion on the person's click; their code folders stay.
 */
export type CodevalancheAppRemovedProject = {
  readonly workspaceId: string
  readonly name: string
  readonly codeFolder: string
  readonly removedAt: string
  /**
   * CVX-038: a deletion that stopped after the project was set aside. It is
   * not an ordinary removal, and the row says so until a Delete finishes it.
   */
  readonly cleanupIncomplete: boolean
}

type RemovedProjectsFetch = typeof fetch

const projects = archiveImport.ArchiveProjects.response.extend({
  errorCode: z.never().optional(), error: z.never().optional(),
  projects: z.array(z.unknown()), unlisted: z.array(z.unknown()).optional(),
})

const workspaceId = z.string().refine(value => value.trim().length > 0)
const deletion = archiveImport.ArchiveRemove.response.extend({
  error: z.never().optional(), errorCode: z.never().optional(),
  failed: z.array(ProjectFailure.pick({ workspaceId: true }).refine(row => !!row.workspaceId.trim())).optional(),
}).refine(row => row.deleted.every(id => !!id.trim()))
const removedProject = RemovedProject.partial().extend({
  workspaceId, name: z.unknown().optional(), codeFolder: z.unknown().optional(),
  removedAt: z.unknown().optional(),
}).passthrough()
const unlistedProject = UnlistedProject.partial().extend({
  workspaceId, name: z.unknown().optional(), kind: z.enum(["folder_missing", "unreadable"]),
  path: UnlistedProject.shape.path.min(1), reason: z.unknown().optional(), since: z.unknown().optional(),
}).passthrough()

function readRemovedProject(value: unknown): CodevalancheAppRemovedProject | null {
  const raw = removedProject.safeParse(value).data
  if (!raw) return null
  return {
    ...raw,
    workspaceId: raw.workspaceId,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : raw.workspaceId,
    codeFolder: typeof raw.codeFolder === "string" ? raw.codeFolder : "",
    removedAt: typeof raw.removedAt === "string" ? raw.removedAt : "",
    cleanupIncomplete: raw.cleanupIncomplete === true,
  }
}

/**
 * #153 (c): a project the sidebar skips -- its folder is gone, or Codevalanche
 * cannot read its data ("quarantined") -- with its path and the recorded reason.
 * Read only; it comes back to the sidebar by itself once it can be read again.
 */
export type CodevalancheAppUnlistedProject = {
  readonly workspaceId: string
  readonly name: string
  readonly kind: "folder_missing" | "unreadable"
  readonly path: string
  readonly reason: string | null
  readonly since: string
}

function readUnlistedProject(value: unknown): CodevalancheAppUnlistedProject | null {
  const raw = unlistedProject.safeParse(value).data
  if (!raw) return null
  return {
    ...raw,
    workspaceId: raw.workspaceId,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : raw.workspaceId,
    kind: raw.kind,
    path: raw.path,
    reason: typeof raw.reason === "string" && raw.reason.trim() ? raw.reason : null,
    since: typeof raw.since === "string" ? raw.since : "",
  }
}

export async function loadCodevalancheAppRemovedProjects(fetchImpl: RemovedProjectsFetch = requestRouteWithin): Promise<{
  readonly removed: CodevalancheAppRemovedProject[]
  readonly unlisted: CodevalancheAppUnlistedProject[]
}> {
  const response = await fetchImpl(archiveImport.ArchiveProjects.path, { cache: "no-store" })
  const body = projects.safeParse(await response.json().catch(() => null)).data
  if (!acceptsArchiveImport("ArchiveProjects", response) || !body) throw new CodevalancheSettingsError("removed_projects_load_failed")
  const removed = body.projects.map(readRemovedProject).filter((project): project is CodevalancheAppRemovedProject => project !== null)
  const unlisted = (body.unlisted ?? []).map(readUnlistedProject).filter((project): project is CodevalancheAppUnlistedProject => project !== null)
  if (!removed.length && !unlisted.length && (body.projects.length || body.unlisted?.length)) {
    throw new CodevalancheSettingsError("removed_projects_load_failed")
  }
  return { removed, unlisted }
}

/** Deletes what Codevalanche keeps for these projects; a refused or failed one is reported, never retried. */
export async function finishCodevalancheAppRemovedProjectsDeletion(
  workspaceIds: readonly string[],
  fetchImpl: RemovedProjectsFetch = requestRouteWithin,
): Promise<{ deleted: string[]; failed: string[] }> {
  const deleted: string[] = []
  const requested = [...new Set(workspaceIds)]
  for (let start = 0; start < requested.length; start += DELETE_BATCH) {
    const batch = requested.slice(start, start + DELETE_BATCH)
    // Without an answer the batch counts as failed below.
    const response = await fetchImpl(archiveImport.ArchiveRemove.path, {
      method: archiveImport.ArchiveRemove.method, headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceIds: batch } satisfies ArchiveImportInput["ArchiveRemove"]),
    }).catch(() => null)
    const body = deletion.safeParse(await response?.json().catch(() => null)).data
    if (response && body && acceptsArchiveImport("ArchiveRemove", response)) {
      const confirmed = new Set(body.deleted)
      for (const failed of body.failed ?? []) confirmed.delete(failed.workspaceId)
      deleted.push(...batch.filter(id => confirmed.has(id)))
    }
  }
  const done = new Set(deleted)
  return { deleted, failed: requested.filter((id) => !done.has(id)) }
}
