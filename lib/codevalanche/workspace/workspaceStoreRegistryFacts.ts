import { isCodevalancheWorkspacePublished } from "./workspaceSchemas.ts"
import { memoizeCodevalancheWorkspaceRead } from "./workspaceRequestReadMemo.ts"
import { CodevalancheWorkspaceAuthError, type CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"
import { notFoundAuthzError } from "../session/sessionErrors.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceTypes.ts"
import { migrateWorkspaceManifestIfNeeded } from "./workspaceStoreManifest.ts"
import type { CodevalancheWorkspaceManifestDurabilityMode } from "./workspaceStoreManifest.ts"

/**
 * The deferred read gets its OWN memo key on purpose.
 *
 * The manifest the two modes return is the same object; what differs is the
 * inspection one of them performed on the way. Sharing one entry between them
 * would let a Running-surface poll that landed first in a request scope take the
 * inspection away from a later caller in that same scope which asked to open the
 * workspace — a caller that would then read a tree whose interrupted transaction
 * had not been rolled back. Two keys, so a deferred read can only ever be reused
 * by another deferred read.
 */
export function readWorkspaceManifestForGetMemoized(
  workspaceId: string,
  tenantContext: CodevalancheWorkspaceTenantContext,
  durability?: CodevalancheWorkspaceManifestDurabilityMode,
): Promise<CodevalancheWorkspaceManifest> {
  const memoPrefix = durability === "defer" ? "workspace-manifest-deferred-durability" : "workspace-manifest"
  return memoizeCodevalancheWorkspaceRead(
    `${memoPrefix}:${tenantContext.tenantId}:${tenantContext.userId}:${workspaceId}`,
    async () => (await migrateWorkspaceManifestIfNeeded(workspaceId, {
      tenantContext,
      ...(durability ? { durability } : {}),
    })).manifest,
  )
}

export function assertCodevalancheWorkspacePublished(
  workspace: CodevalancheWorkspaceManifest,
  allowUnpublished?: boolean,
) {
  if (!isCodevalancheWorkspacePublished(workspace) && !allowUnpublished) {
    throw notFoundAuthzError("Workspace not found.")
  }
}

export function isWorkspaceManifestNotFoundError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: string }).code === "ENOENT"
  }
  if (error instanceof CodevalancheWorkspaceAuthError && error.status === 404) {
    return true
  }
  // The words are only the fallback for an error that carries no code at all
  // (a code, like a migration preflight refusal's, is decided above). A
  // refusal that quotes an ENOENT from somewhere else is not a missing workspace.
  return error instanceof Error && /workspace .*not found|ENOENT|no such file/i.test(error.message)
}
