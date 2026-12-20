import { AsyncLocalStorage } from "node:async_hooks"
import path from "node:path"
import { withRecoverableFileLock } from "../../codevalanche/workspace/recoverableFileLock.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath, resolveCodevalancheWorkspaceMetadataStorageRoot } from "../../codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { assertCodevalancheWorkspaceRootIdentity } from "../../codevalanche/workspace/workspaceRootIdentity.ts"
import { withCodevalancheWorkspaceMutationLock } from "../../codevalanche/workspace/workspaceMutationMutex.ts"

const scope = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>()

function barrierResource(workspaceRoot: string) {
  const root = path.resolve(workspaceRoot)
  const lockPath = resolveCodevalancheWorkspaceInternalMetadataPath(root, "automations/native-admission-maintenance.lock")
  const identity = assertCodevalancheWorkspaceRootIdentity(resolveCodevalancheWorkspaceMetadataStorageRoot(root))
  // Native/canonical spelling and physical identity preserve aliases without
  // conflating distinct roots in a case-sensitive Windows directory. The
  // metadata storage root also keeps different tenant sidecars independent.
  const key = JSON.stringify([identity.realPath, identity.device, identity.inode, identity.birthtimeMs])
  return { lockPath, key }
}

/** Admission/publication precedes ledger locks; never hold this over a model. */
export async function withAutomationWorkspaceBarrier<T>(workspaceRoot: string, callback: () => Promise<T>): Promise<T> {
  const { lockPath, key } = barrierResource(workspaceRoot)
  const parent = scope.getStore()
  if (parent?.get(key)?.active) return callback()
  return withCodevalancheWorkspaceMutationLock(key, () => withRecoverableFileLock({
    lockPath, timeoutMs: 90_000, staleMs: 30_000, retryMs: 20,
    // No legacy writer used this path. Preserve any unknown legacy owner.
    isLegacyOwnerAlive: () => true,
    createTimeoutError: () => new Error("automation_workspace_barrier_timeout"),
  }, async () => {
    const token = { active: true }
    const nested = new Map(parent)
    nested.set(key, token)
    try { return await scope.run(nested, callback) } finally { token.active = false }
  }))
}
