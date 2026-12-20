import { getEnvironment } from '../../config/environment.ts'
import fs from "node:fs/promises"
import path from "node:path"
import { isCodevalancheWorkspaceResourceId } from "./workspacePathPolicyShared.ts"
import { CodevalancheWorkspaceAuthError } from "./workspaceTenantContext.ts"

export function getWorkspaceStorageRoot() {
  const override = getEnvironment().CODEVALANCHE_WORKSPACE_ROOT?.trim()
  if (override) {
    return path.resolve(/* turbopackIgnore: true */ override)
  }
  return path.join(/* turbopackIgnore: true */ process.cwd(), ".creator-workspaces")
}

export async function ensureWorkspaceStorageRoot() {
  await fs.mkdir(
    /* turbopackIgnore: true */ getWorkspaceStorageRoot(),
    { recursive: true },
  )
}

export function getTenantStorageRoot(tenantId: string) {
  const storageRoot = getWorkspaceStorageRoot()
  if (isTenantScopedWorkspaceStorageRoot(storageRoot, tenantId)) return storageRoot
  assertCodevalancheTenantStorageSegment(tenantId)
  const tenantRoot = path.join(/* turbopackIgnore: true */ storageRoot, tenantId)
  // CV-004: whatever produced the tenant id, its directory is one level under
  // the storage root and nowhere else.
  if (path.dirname(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ tenantRoot)) !== path.resolve(/* turbopackIgnore: true */ storageRoot)) {
    throw new CodevalancheWorkspaceAuthError("Tenant is not allowed.", 403)
  }
  return tenantRoot
}

/**
 * CV-004: a tenant id is a directory name. It may not be empty, `.` or `..`,
 * carry a separator, a drive or stream colon, a wildcard or control character,
 * end in a dot or space (Windows drops those), or name a Windows device.
 */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i

export function isCodevalancheTenantStorageSegment(tenantId: unknown): tenantId is string {
  if (typeof tenantId !== "string" || tenantId.length === 0 || tenantId.length > 128) return false
  if (tenantId === "." || tenantId === "..") return false
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f<>:"/\\|?*]/.test(tenantId)) return false
  if (/[. ]$/.test(tenantId) || tenantId.trim() !== tenantId) return false
  return !WINDOWS_DEVICE_NAME.test(tenantId)
}

function assertCodevalancheTenantStorageSegment(tenantId: string) {
  if (!isCodevalancheTenantStorageSegment(tenantId)) {
    throw new CodevalancheWorkspaceAuthError("Tenant is not allowed.", 403)
  }
}

export function getTenantWorkspaceDirectory(tenantId: string, workspaceId: string) {
  if (!isCodevalancheWorkspaceResourceId(workspaceId)) {
    throw new CodevalancheWorkspaceAuthError("Workspace not found.", 404)
  }
  return path.join(
    /* turbopackIgnore: true */ getTenantStorageRoot(tenantId),
    workspaceId,
  )
}

export function getNestedTenantWorkspaceDirectory(tenantId: string, workspaceId: string) {
  if (!isCodevalancheWorkspaceResourceId(workspaceId)) {
    throw new CodevalancheWorkspaceAuthError("Workspace not found.", 404)
  }
  return path.join(
    /* turbopackIgnore: true */ getTenantStorageRoot(tenantId),
    tenantId,
    workspaceId,
  )
}

function isTenantScopedWorkspaceStorageRoot(storageRoot: string, tenantId: string) {
  if (!isCodevalancheTenantStorageSegment(tenantId)) return false
  return path.basename(storageRoot).toLowerCase() === tenantId.toLowerCase()
}
