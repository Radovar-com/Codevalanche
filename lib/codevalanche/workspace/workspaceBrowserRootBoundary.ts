import { getEnvironment } from '../../config/environment.ts'
import { realpathSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { BROWSER_WORKSPACE_POLICY_HEADER, isBrowserWorkspaceOutsidePrivateRoots } from '../../../desktop/bridge/browser/privateRoots.mjs'
import { SessionAuthzError } from '../session/sessionErrors.ts'
import { getTenantWorkspaceDirectory } from './workspaceStoragePaths.ts'
import { assertCodevalancheWorkspaceRootIdentity } from './workspaceRootIdentity.ts'

type RegisteredWorkspaceProvenance = { workspaceId: string; tenantId: string }

const browserRequest = new AsyncLocalStorage<Request>()

export function runWithCodevalancheBrowserWorkspacePolicy<T>(request: Request, run: () => T): T {
  return browserRequest.run(request, run)
}

/** Root-addressed agent routes use the same policy without replacing their
 * attested run scope, tenant binding or per-workspace authorization. */
export function assertCurrentCodevalancheBrowserWorkspaceRoot(rootDir: string, provenance?: RegisteredWorkspaceProvenance) {
  const request = browserRequest.getStore()
  if (request) assertCodevalancheBrowserWorkspaceRoot(request, rootDir, provenance)
}

export function isCurrentCodevalancheBrowserWorkspaceRootAllowed(rootDir: string, provenance?: RegisteredWorkspaceProvenance) {
  const request = browserRequest.getStore()
  return !request || isCodevalancheBrowserWorkspaceRootAllowed(request, rootDir, provenance)
}

/** The sidecar receives this locator from the native shell at startup. No
 * product-name, registry-directory or ambient home inference supplies authority. */
export function isCodevalancheBrowserWorkspaceRootAllowed(request: Request, rootDir: string, provenance?: RegisteredWorkspaceProvenance) {
  if (request.headers.get(BROWSER_WORKSPACE_POLICY_HEADER) !== '1') return true
  const profile = getEnvironment().CODEVALANCHE_DESKTOP_USER_DATA_DIR
  if (isBrowserWorkspaceOutsidePrivateRoots(rootDir, [profile], { resolvePhysicalPath: realpathSync.native })) return true
  if (!provenance?.tenantId || !provenance.workspaceId || !profile) return false
  try {
    // This is the existing server-owned registry location for THIS tenant/ID,
    // not a prefix exception for paths resembling an in-app project. An old
    // adopted auth folder has a different physical root than its registry slot.
    const expected = assertCodevalancheWorkspaceRootIdentity(getTenantWorkspaceDirectory(provenance.tenantId, provenance.workspaceId))
    const actual = assertCodevalancheWorkspaceRootIdentity(rootDir)
    const relative = path.relative(realpathSync.native(profile), actual.realPath)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false
    return actual.device === expected.device && actual.inode === expected.inode && actual.birthtimeMs === expected.birthtimeMs
      && (process.platform === 'win32' ? actual.realPath.toLowerCase() === expected.realPath.toLowerCase() : actual.realPath === expected.realPath)
  } catch { return false }
}

function assertCodevalancheBrowserWorkspaceRoot(request: Request, rootDir: string, provenance?: RegisteredWorkspaceProvenance) {
  if (!isCodevalancheBrowserWorkspaceRootAllowed(request, rootDir, provenance)) {
    throw new SessionAuthzError({ allowed: false, status: 403, reason: 'local-constraint', detail: 'Browser access to app-private workspace roots is refused.' })
  }
}
