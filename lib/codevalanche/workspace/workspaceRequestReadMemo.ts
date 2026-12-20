import { AsyncLocalStorage } from "node:async_hooks"

/**
 * Per-render memo for workspace READS.
 *
 * One Studio render read the same workspace manifest three times
 * (`app/studio/page.tsx`, `workspaceConversation.ts`, `workspaceActivityLedger.ts`),
 * the agent-loop history three times and the activity ledger twice, each read
 * going back to disk and through the physical-root identity checks. The reads
 * are pure for the life of one render, so the render memoises them: the first
 * caller's promise is the answer for every later caller with the same key.
 *
 * Scoped, not global. Only a caller that opts in with
 * `runWithCodevalancheWorkspaceReadMemo` gets memoised reads; API routes,
 * mutations and tests outside a scope keep calling through, so nothing that
 * WRITES can observe a stale read. React's `cache()` was not used because it
 * keys on argument identity and every caller here builds a fresh options
 * object, so it would never have hit.
 *
 * A rejected read is dropped from the scope so the next caller retries rather
 * than inheriting the failure.
 */
type CodevalancheWorkspaceReadMemoScope = {
  readonly async: Map<string, Promise<unknown>> | null
  readonly sync: Map<string, unknown>
}

const readMemoStorage = new AsyncLocalStorage<CodevalancheWorkspaceReadMemoScope>()

/**
 * It nests (N27, 13 Oct): a read already inside a full read memo joins that
 * scope instead of opening a second, empty one. The transcript page opens its
 * own scope, and its route now opens one around the session door as well; a
 * fresh inner scope threw away the manifest the door had just read and opened
 * the workspace again. Both are reads by contract, so joining them shares
 * nothing a writer could observe. Inside a physical-fact scope (no `async`
 * map) this still opens a full scope of its own.
 */
export function runWithCodevalancheWorkspaceReadMemo<T>(callback: () => T): T {
  if (readMemoStorage.getStore()?.async) return callback()
  return readMemoStorage.run({ async: new Map(), sync: new Map() }, callback)
}

/**
 * A scope that shares ONLY the synchronous physical facts, never a read.
 *
 * The registry listing is the caller this exists for. It reads 51 manifests and,
 * for the entries it cannot read, it WRITES a quarantine marker and reconciles a
 * reserved role — so it may not run inside a read memo, where a writer could be
 * handed a manifest another leg of the same call read a moment earlier. What it
 * repeats is not the reads: it is `assertCodevalancheWorkspaceRootIdentity` on
 * the SAME registry directory, eight to seventeen times per entry, each one a
 * synchronous `lstatSync` + `realpathSync.native` on the loop the whole sidecar
 * shares.
 *
 * So this scope carries the `sync` map and no `async` map at all:
 * `memoizeCodevalancheWorkspaceRead` sees `async === null` and calls straight
 * through, exactly as it does with no scope open. A write inside this scope can
 * never observe a memoised read, because there are none to observe.
 *
 * It nests: a caller already inside a full read memo keeps that scope.
 */
export function runWithCodevalancheWorkspacePhysicalFactMemo<T>(callback: () => T): T {
  const existing = readMemoStorage.getStore()
  if (existing) return callback()
  return readMemoStorage.run({ async: null, sync: new Map() }, callback)
}

/** Whether this scope already holds the answer to `key`. Never takes a read. */
export function hasCodevalancheWorkspaceSynchronousReadMemo(key: string): boolean {
  return readMemoStorage.getStore()?.sync.has(key) ?? false
}

export function memoizeCodevalancheWorkspaceRead<T>(key: string, read: () => Promise<T>): Promise<T> {
  const scope = readMemoStorage.getStore()
  const memo = scope?.async
  if (!memo) return read()
  const existing = memo.get(key)
  if (existing) return existing as Promise<T>
  const pending = read()
  memo.set(key, pending)
  pending.catch(() => {
    if (memo.get(key) === pending) memo.delete(key)
  })
  return pending
}

/**
 * Synchronous counterpart for physical facts repeatedly checked by one read.
 * Failed reads are never stored. Callers must include their authority
 * generation/identity in `key`; this helper creates no global TTL or verdict.
 */
export function memoizeCodevalancheWorkspaceSynchronousRead<T>(key: string, read: () => T): T {
  const scope = readMemoStorage.getStore()
  if (!scope) return read()
  if (scope.sync.has(key)) return scope.sync.get(key) as T
  const value = read()
  scope.sync.set(key, value)
  return value
}
