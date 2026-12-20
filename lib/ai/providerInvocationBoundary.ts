import { AsyncLocalStorage } from "node:async_hooks"

const activeObserver = new AsyncLocalStorage<() => void>()
const activePreparationObserver = new AsyncLocalStorage<() => Promise<void>>()

export function markAiProviderInvocationBoundaryEntered() {
  activeObserver.getStore()?.()
}

export function prepareAiProviderInvocationBoundary(): Promise<void> | undefined {
  return activePreparationObserver.getStore()?.()
}
