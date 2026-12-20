import fs from "node:fs/promises"
import path from "node:path"

import { getTenantWorkspaceDirectory } from "./workspaceStoragePaths.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { prepareContainedWriteUnderRoot } from "./workspaceStoreFileTree.ts"

const CODEVALANCHE_WORKSPACE_REGISTRY_REMOVAL_MARKER = "registry-removed.json"

export type CodevalancheWorkspaceRegistryRemovalMarker = {
  workspaceId: string
  tenantId: string
  removedAt: string
  removedBy: string | null
  note: string
  /** Set once "Delete project" removed everything Codevalanche kept for it (#94). */
  appDataDeletedAt?: string
}

export function buildCodevalancheWorkspaceRegistryRemovalMarkerPath(input: {
  tenantId: string
  workspaceId: string
}) {
  return path.join(
    getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    CODEVALANCHE_WORKSPACE_REGISTRY_REMOVAL_MARKER,
  )
}

/**
 * The marker is the REGISTRY half of a removal: the workspace stops appearing in
 * project lists. On its own it removes no file. "Delete project" (#94) writes it
 * first and then deletes what Codevalanche kept for the project, never its code:
 * see workspaceProjectDeletion.ts. A project removed before #94 still has its
 * app data; the App Archive lists it so the deletion can be finished.
 */
export async function markCodevalancheWorkspaceRemovedFromRegistry(input: {
  tenantId: string
  workspaceId: string
  removedBy?: string | null
}): Promise<CodevalancheWorkspaceRegistryRemovalMarker> {
  // Preserve workspace-wide serialization used by conversation mutations,
  // then take the tenant-qualified registry lock. Maintenance already owns the
  // latter and calls the lock-held publisher directly.
  return withCodevalancheWorkspaceMutationLock(input.workspaceId, () =>
    withCodevalancheWorkspaceMutationLock(
      buildCodevalancheWorkspaceRegistryMutationLockKey(input.tenantId, input.workspaceId),
      () => publishCodevalancheWorkspaceRegistryRemovalMarkerLockHeld(input),
    ))
}

export function buildCodevalancheWorkspaceRegistryMutationLockKey(
  tenantId: string,
  workspaceId: string,
) {
  return `workspace-registry:${tenantId.trim()}:${workspaceId.trim()}`
}

/** The caller must already hold buildCodevalancheWorkspaceRegistryMutationLockKey(...). */
export async function publishCodevalancheWorkspaceRegistryRemovalMarkerLockHeld(input: {
  tenantId: string
  workspaceId: string
  removedBy?: string | null
}): Promise<CodevalancheWorkspaceRegistryRemovalMarker> {
  const existing = await readCodevalancheWorkspaceRegistryRemovalMarkerStrict(input)
  if (existing) return existing
  const marker: CodevalancheWorkspaceRegistryRemovalMarker = {
    workspaceId: input.workspaceId,
    tenantId: input.tenantId,
    removedAt: new Date().toISOString(),
    removedBy: input.removedBy?.trim() || null,
    note: "Project files are preserved on disk. Delete this file to restore the project in Codevalanche.",
  }
  const markerPath = await prepareContainedWriteUnderRoot({
    containmentRoot: getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    filePath: buildCodevalancheWorkspaceRegistryRemovalMarkerPath(input),
    refusalLabel: "Workspace registry removal marker",
    createParentDirectory: false,
  })
  await writeJsonFileAtomic(markerPath, marker)
  return marker
}

export async function readCodevalancheWorkspaceRegistryRemovalMarkerStrict(input: {
  tenantId: string
  workspaceId: string
}): Promise<CodevalancheWorkspaceRegistryRemovalMarker | null> {
  const markerPath = buildCodevalancheWorkspaceRegistryRemovalMarkerPath(input)
  try {
    await fs.access(/*turbopackIgnore: true*/ markerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
  const containedMarkerPath = await prepareContainedWriteUnderRoot({
    containmentRoot: getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    filePath: markerPath,
    refusalLabel: "Workspace registry removal marker",
    createParentDirectory: false,
  })
  let source: string
  try {
    source = await fs.readFile(/*turbopackIgnore: true*/ containedMarkerPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
  const parsed = JSON.parse(source) as Partial<CodevalancheWorkspaceRegistryRemovalMarker>
  if (
    parsed.workspaceId !== input.workspaceId ||
    parsed.tenantId !== input.tenantId ||
    typeof parsed.removedAt !== "string" ||
    !Number.isFinite(Date.parse(parsed.removedAt)) ||
    (parsed.removedBy !== null && typeof parsed.removedBy !== "string") ||
    typeof parsed.note !== "string" ||
    (parsed.appDataDeletedAt !== undefined && (typeof parsed.appDataDeletedAt !== "string" || !Number.isFinite(Date.parse(parsed.appDataDeletedAt))))
  ) {
    throw new Error("Workspace registry removal marker is invalid.")
  }
  return parsed as CodevalancheWorkspaceRegistryRemovalMarker
}

export async function isCodevalancheWorkspaceRemovedFromRegistry(input: {
  tenantId: string
  workspaceId: string
}): Promise<boolean> {
  // Missing or unreadable marker means "listed": listing preserves data and is
  // the safe default — this is a visibility preference, not an enforcement gate.
  try {
    await fs.access(/*turbopackIgnore: true*/ buildCodevalancheWorkspaceRegistryRemovalMarkerPath(input))
    return true
  } catch {
    return false
  }
}
