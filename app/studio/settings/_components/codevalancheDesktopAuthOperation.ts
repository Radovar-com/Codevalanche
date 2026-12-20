import {
  delayWithAbort,
  throwIfAborted,
} from "../../../../lib/ai/abort.ts"

type CodevalancheDesktopAuthOperation = {
  readonly generation: number
  readonly controller: AbortController
  readonly signal: AbortSignal
}

export type CodevalancheDesktopAuthOperationCoordinator = {
  begin: () => CodevalancheDesktopAuthOperation
  cancel: () => void
  complete: (operation: CodevalancheDesktopAuthOperation) => boolean
  isCurrent: (operation: CodevalancheDesktopAuthOperation) => boolean
}

/**
 * Latest-operation authority for account UI work. Starting a new observation
 * revokes the previous one; completion can publish state only while it still
 * owns the current generation.
 */
export function createCodevalancheDesktopAuthOperationCoordinator(): CodevalancheDesktopAuthOperationCoordinator {
  let generation = 0
  let current: CodevalancheDesktopAuthOperation | null = null

  return {
    begin() {
      current?.controller.abort()
      const controller = new AbortController()
      const operation = {
        generation: generation += 1,
        controller,
        signal: controller.signal,
      }
      current = operation
      return operation
    },
    cancel() {
      generation += 1
      current?.controller.abort()
      current = null
    },
    complete(operation) {
      if (current !== operation || operation.signal.aborted) return false
      current = null
      return true
    },
    isCurrent(operation) {
      return current === operation
        && operation.generation === generation
        && !operation.signal.aborted
    },
  }
}

export function throwIfCodevalancheDesktopAuthOperationAborted(signal?: AbortSignal): void {
  throwIfAborted(signal)
}

export function waitForCodevalancheDesktopAuthOperation(
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return delayWithAbort(delayMs, signal)
}
