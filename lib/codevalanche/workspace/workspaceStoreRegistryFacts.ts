import { isCodevalancheWorkspacePublished } from "./workspaceSchemas.ts"
import { CodevalancheWorkspaceAuthError, type CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"
import { notFoundAuthzError } from "../session/sessionErrors.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceTypes.ts"
import { migrateWorkspaceManifestIfNeeded } from "./workspaceStoreManifest.ts"
import type { CodevalancheWorkspaceManifestDurabilityMode } from "./workspaceStoreManifest.ts"

export async function readWorkspaceManifestForGet(
  workspaceId: string,
  tenantContext: CodevalancheWorkspaceTenantContext,
  durability?: CodevalancheWorkspaceManifestDurabilityMode,
): Promise<CodevalancheWorkspaceManifest> {
  return (await migrateWorkspaceManifestIfNeeded(workspaceId, {
    tenantContext,
    ...(durability ? { durability } : {}),
  })).manifest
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
