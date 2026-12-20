import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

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

const ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/archive/workspaces")
const DELETE_BATCH = 500

function readRemovedProject(value: unknown): CodevalancheAppRemovedProject | null {
  const raw = value as { workspaceId?: unknown; name?: unknown; codeFolder?: unknown; removedAt?: unknown; cleanupIncomplete?: unknown } | null
  if (!raw || typeof raw.workspaceId !== "string" || !raw.workspaceId) return null
  return {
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
  const raw = value as Partial<Record<keyof CodevalancheAppUnlistedProject, unknown>> | null
  if (!raw || typeof raw.workspaceId !== "string" || !raw.workspaceId || typeof raw.path !== "string" || !raw.path) return null
  if (raw.kind !== "folder_missing" && raw.kind !== "unreadable") return null
  return {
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
  const response = await fetchImpl(ROUTE, { cache: "no-store" })
  const body = await response.json().catch(() => null) as { ok?: boolean; projects?: unknown; unlisted?: unknown } | null
  if (!response.ok || body?.ok !== true || !Array.isArray(body.projects)) throw new CodevalancheSettingsError("removed_projects_load_failed")
  return {
    removed: body.projects.map(readRemovedProject).filter((project): project is CodevalancheAppRemovedProject => project !== null),
    // A server from before #153 (c) sends no `unlisted`: nothing to show, not a failure.
    unlisted: Array.isArray(body.unlisted)
      ? body.unlisted.map(readUnlistedProject).filter((project): project is CodevalancheAppUnlistedProject => project !== null)
      : [],
  }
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
    try {
      const response = await fetchImpl(ROUTE, {
        method: "DELETE", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceIds: batch }),
      })
      const body = await response.json().catch(() => null) as { ok?: boolean; deleted?: unknown } | null
      if (response.ok && body?.ok === true && Array.isArray(body.deleted)) {
        const confirmed = new Set(body.deleted.filter((id): id is string => typeof id === "string"))
        deleted.push(...batch.filter((id) => confirmed.has(id)))
      }
    } catch {
      // The batch counts as failed below.
    }
  }
  const done = new Set(deleted)
  return { deleted, failed: requested.filter((id) => !done.has(id)) }
}
