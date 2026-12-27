import { AsyncLocalStorage } from "node:async_hooks"

/**
 * A scope that shares ONLY synchronous physical facts, never a read.
 *
 * The registry listing is the caller this exists for. It reads 51 manifests and
 * repeats `assertCodevalancheWorkspaceRootIdentity` on the SAME registry
 * directory, eight to seventeen times per entry, each one a synchronous
 * `lstatSync` + `realpathSync.native`. The listing also WRITES (a quarantine
 * marker, a reconciled reserved role), so no answer of an asynchronous read is
 * ever kept here: a write inside the scope can never observe a stale read.
 *
 * It nests: a caller already inside a scope keeps that scope.
 */
const physicalFactStorage = new AsyncLocalStorage<Map<string, unknown>>()

export function runWithCodevalancheWorkspacePhysicalFactMemo<T>(callback: () => T): T {
  if (physicalFactStorage.getStore()) return callback()
  return physicalFactStorage.run(new Map(), callback)
}

/** Whether this scope already holds the answer to `key`. Never takes a read. */
export function hasCodevalancheWorkspaceSynchronousReadMemo(key: string): boolean {
  return physicalFactStorage.getStore()?.has(key) ?? false
}

/**
 * Keeps a physical fact that one listing checks repeatedly.
 * Failed reads are never stored. Callers must include their authority
 * generation/identity in `key`; this helper creates no global TTL or verdict.
 */
export function memoizeCodevalancheWorkspaceSynchronousRead<T>(key: string, read: () => T): T {
  const facts = physicalFactStorage.getStore()
  if (!facts) return read()
  if (facts.has(key)) return facts.get(key) as T
  const value = read()
  facts.set(key, value)
  return value
}
