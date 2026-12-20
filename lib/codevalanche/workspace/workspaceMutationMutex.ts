import { throwIfAborted, withAbortSignal } from "../../ai/abort.ts"

// Route bundles and hot reload can instantiate this module more than once
// inside the same server process. The resource being locked is still shared.
// Keep the wait chain with that process, not with an individual module copy.
const lockRegistry = globalThis as typeof globalThis & {
  __codevalancheWorkspaceMutationLocks?: Map<string, Promise<void>>
}
const workspaceMutationLocks = lockRegistry.__codevalancheWorkspaceMutationLocks
  ??= new Map<string, Promise<void>>()

export async function withCodevalancheWorkspaceMutationLock<T>(
  key: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const lockKey = key.trim()
  if (!lockKey) {
    throw new Error("Workspace mutation lock key is required.")
  }

  const previous = workspaceMutationLocks.get(lockKey) ?? Promise.resolve()
  let releaseCurrent: () => void = () => undefined
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve
  })
  const next = previous.catch(() => undefined).then(() => current)
  workspaceMutationLocks.set(lockKey, next)

  let lockEntered = false

  try {
    await withAbortSignal(previous.catch(() => undefined), signal)
    throwIfAborted(signal)
    lockEntered = true
    return await fn()
  } finally {
    releaseCurrent()
    if (lockEntered) {
      if (workspaceMutationLocks.get(lockKey) === next) {
        workspaceMutationLocks.delete(lockKey)
      }
    } else {
      void next.then(() => {
        if (workspaceMutationLocks.get(lockKey) === next) {
          workspaceMutationLocks.delete(lockKey)
        }
      })
    }
  }
}

