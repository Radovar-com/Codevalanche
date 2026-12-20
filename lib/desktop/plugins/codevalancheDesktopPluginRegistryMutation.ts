import { AsyncLocalStorage } from "node:async_hooks"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { isCodevalancheFileLockHeldError, withCodevalancheFileLockAsync } from "../../agent/codevalancheFileLock.ts"
import { isCodevalancheConnectorLockBusy, withCodevalancheConnectorLock } from "../codevalancheDesktopConnectorStore.ts"
import { resolveCodevalancheDesktopSettingsPath, type CodevalancheDesktopSettingsLoaderEnv } from "../codevalancheDesktopSettingsLoader.ts"

const KEY = Symbol.for("codevalanche.plugin-registry-mutation-context")
type LockContext = AsyncLocalStorage<ReadonlySet<string>>
function context(): LockContext {
  const holder = globalThis as unknown as Record<symbol, LockContext | undefined>
  return holder[KEY] ??= new AsyncLocalStorage<ReadonlySet<string>>()
}

/** The connector queue key both forms below share: ONE lock in this process. */
const REGISTRY_QUEUE_KEY = "registry"

function resolveMutationLockPath(env: CodevalancheDesktopSettingsLoaderEnv): string | null {
  const settingsPath = resolveCodevalancheDesktopSettingsPath(env)
  return settingsPath ? path.join(path.dirname(settingsPath), "plugins-registry.mutation.lock") : null
}

/** One read-modify-write authority for Settings, connectors and legacy migration. */
export async function withCodevalancheDesktopPluginRegistryMutation<T>(
  task: () => Promise<T>,
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
): Promise<T> {
  const lockPath = resolveMutationLockPath(env)
  if (!lockPath) return task() // The existing writer refuses an unavailable path.
  const held = context().getStore()
  if (held?.has(lockPath)) return task()
  // Reuse the connector queue across Next route bundles, and the existing file
  // lock across server processes. Only the owning async chain may re-enter.
  return withCodevalancheConnectorLock(REGISTRY_QUEUE_KEY, async () => {
    await mkdir(path.dirname(lockPath), { recursive: true })
    return withCodevalancheFileLockAsync({
      lockPath,
      onHeld: "plugin_registry_busy",
      fn: () => context().run(new Set([...(held ?? []), lockPath]), task),
    })
  })
}

/**
 * The SAME lock for work that may simply be skipped (S1: the at-rest migration
 * a plain read starts). It runs `task` only when no mutation holds or waits for
 * the registry -- in this process (the shared connector queue) or in another
 * server process (one attempt at the file lock, no wait) -- and otherwise
 * answers `{ ran: false }` at once, so a read never queues behind a save. The
 * owning async chain re-enters exactly as with the waiting form.
 */
export async function tryWithCodevalancheDesktopPluginRegistryMutation<T>(
  task: () => Promise<T>,
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
): Promise<{ ran: true; value: T } | { ran: false }> {
  const lockPath = resolveMutationLockPath(env)
  if (!lockPath) return { ran: true, value: await task() }
  const held = context().getStore()
  if (held?.has(lockPath)) return { ran: true, value: await task() }
  if (isCodevalancheConnectorLockBusy(REGISTRY_QUEUE_KEY)) return { ran: false }
  let acquired = false
  try {
    return await withCodevalancheConnectorLock(REGISTRY_QUEUE_KEY, async () => {
      await mkdir(path.dirname(lockPath), { recursive: true })
      return withCodevalancheFileLockAsync({
        lockPath,
        timeoutMs: 0,
        onHeld: "plugin_registry_busy",
        fn: async () => {
          acquired = true
          return { ran: true as const, value: await context().run(new Set([...(held ?? []), lockPath]), task) }
        },
      })
    })
  } catch (error) {
    // Only a lock another process holds is a skip; the task's own failure is its caller's.
    if (!acquired && isCodevalancheFileLockHeldError(error)) return { ran: false }
    throw error
  }
}
