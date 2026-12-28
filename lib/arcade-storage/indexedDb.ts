import {
  ArcadeStorageError,
  type ArcadeStorageAdapter, type ArcadeStorageIssue, type ArcadeStorageReporter,
} from "../contracts/arcade/storage.ts"

export type { ArcadeStorageAdapter, ArcadeStorageReporter } from "../contracts/arcade/storage.ts"

const database = "cv.arcade.storage"
const storeName = "entries"
const version = 1

// V1 uses two unrelated key formats. Do not iterate origin storage or accept
// arbitrary prefixes: encodeURIComponent does not escape dots in a profile.
const suffixes = [
  ".dock", ".sound", ".daily.v1", ".library.v1", ".request.v1", ".job.v1",
  ".bloomfall.v1", ".reef", ".dice", ".supernova", ".merge", ".express",
  ".golf", ".post", ".memory", ".poles", ".bubbles", ".blocks",
]

function keysFor(profile: string) {
  if (typeof profile !== "string" || !profile.trim()) throw new ArcadeStorageError("profile")
  let root: string
  try { root = "cv.arcade.v1." + encodeURIComponent(profile) }
  catch { throw new ArcadeStorageError("profile") }
  const id = JSON.stringify(profile)
  const scores = "cv.arcade.scores.v1:" + id
  const scoreKeys = [scores + ":consent", scores + ":local"]
  const keys = new Set([root, ...suffixes.map(suffix => root + suffix),
    ...scoreKeys, "cv.arcade.rail.v1:" + id, "cv.arcade.enabled.v1:" + id])
  return { root, keys, scoreKeys }
}

function isPreferences(raw: string) {
  try {
    const value = JSON.parse(raw)
    return typeof value?.last === "string" && Array.isArray(value.fav)
  } catch {
    // Not JSON: a payload for the codec that owns it.
    return false
  }
}

function legacyValue(root: string, key: string) {
  const raw = globalThis.localStorage.getItem(key)
  if (raw === null) return null
  // A legacy profile named "a.dice" can collide with the dice slot of "a".
  // Studio profiles are JSON tuples, but plain profile IDs are also accepted.
  const ambiguousRoot = key === root && suffixes.some(suffix => root.endsWith(suffix))
  if (ambiguousRoot || key.startsWith(root + ".")) {
    if (isPreferences(raw) !== ambiguousRoot) return null
  }
  return raw
}

function failure(reason: unknown, fallback: ArcadeStorageIssue = "unavailable") {
  if (reason instanceof ArcadeStorageError) return reason
  const name = reason instanceof Error ? reason.name : ""
  if (name === "QuotaExceededError") return new ArcadeStorageError("quota")
  if (name === "InvalidStateError" || name === "AbortError" || name === "UnknownError")
    return new ArcadeStorageError("disconnected")
  return new ArcadeStorageError(fallback)
}

function report(listener: ArcadeStorageReporter | undefined, error: ArcadeStorageError) {
  try { listener?.(error) } catch (broken) { reportError(broken) }
}

function connect(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(database, version)
    let abandoned = false
    req.onblocked = () => {
      abandoned = true
      reject(new ArcadeStorageError("blocked"))
    }
    req.onupgradeneeded = () => {
      if (abandoned) { req.transaction?.abort(); return }
      req.result.createObjectStore(storeName)
    }
    req.onerror = () => reject(failure(req.error))
    req.onsuccess = () => {
      if (abandoned) req.result.close()
      else resolve(req.result)
    }
  })
}

// The [profile] row is both migration marker and per-key version index.
// A deletion keeps its revision to distinguish an empty slot from a stale one.
// Values live at [profile, key]. Small commits never read or clone the library.
type SavedHead = { generation: string; revisions: Record<string, number> }
type SavedScope = ReturnType<typeof keysFor>
type SavedChanges = Map<string, string | null>

function transact(db: IDBDatabase, profile: string,
  work: (store: IDBObjectStore, head: SavedHead | undefined) => SavedHead,
): Promise<SavedHead> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite")
    const store = tx.objectStore(storeName)
    let problem: ArcadeStorageError | undefined
    let result: SavedHead
    tx.oncomplete = () => resolve(result)
    tx.onerror = event => {
      const cause = (event.target as IDBRequest).error
      problem ??= failure(cause)
    }
    tx.onabort = () => reject(problem ?? failure(tx.error, "disconnected"))
    const request = store.get([profile])
    request.onsuccess = () => {
      try {
        result = work(store, request.result)
      } catch (reason) {
        problem = failure(reason)
        tx.abort()
      }
    }
  })
}

async function hydrate(db: IDBDatabase, profile: string, scope: SavedScope, cache: Map<string, string>) {
  // All reads, initial copies and marker share one transaction across windows.
  return transact(db, profile, (store, head) => {
    if (!head) {
      const migrated: SavedHead = { generation: crypto.getRandomValues(new Uint32Array(4)).join("-"), revisions: {} }
      for (const key of scope.keys) {
        const raw = legacyValue(scope.root, key)
        if (raw === null) continue
        store.add(raw, [profile, key])
        cache.set(key, raw)
        migrated.revisions[key] = 1
      }
      store.add(migrated, [profile])
      return migrated
    }
    if (typeof head.generation !== "string" || !head.revisions) throw new ArcadeStorageError("unavailable")
    for (const key of scope.keys) {
      const read = store.get([profile, key])
      read.onsuccess = () => {
        if (read.result === undefined) return
        if (typeof read.result !== "string") { store.transaction.abort(); return }
        cache.set(key, read.result)
      }
    }
    return head
  })
}

function commit(db: IDBDatabase, profile: string, snapshot: SavedHead, batch: SavedChanges) {
  return transact(db, profile, (store, current) => {
    if (!current || current.generation !== snapshot.generation) throw new ArcadeStorageError("conflict")
    for (const key of batch.keys()) {
      if (current.revisions[key] !== snapshot.revisions[key]) throw new ArcadeStorageError("conflict")
    }
    // Never adopt a revision for a value this window has not actually seen.
    const revisions = { ...snapshot.revisions }
    for (const [key, raw] of batch) {
      if (raw === null) store.delete([profile, key])
      else store.put(raw, [profile, key])
      revisions[key] = current.revisions[key] = (current.revisions[key] ?? 0) + 1
    }
    store.put(current, [profile])
    return { generation: snapshot.generation, revisions }
  })
}

/** Open before mounting the profile. A failed initialization rejects instead
 * of presenting an empty snapshot that could overwrite an existing profile. */
export async function openArcadeStorage(
  profileKey: string, onError?: ArcadeStorageReporter,
): Promise<ArcadeStorageAdapter> {
  const cache = new Map<string, string>()
  const pending: SavedChanges = new Map()
  let scope: SavedScope
  let snapshot: SavedHead
  let db: IDBDatabase | undefined
  let closed = false
  let issue: ArcadeStorageError | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  let scores: BroadcastChannel | undefined
  let refreshAfterOpen = false

  // The synchronous score store listens for storage events, notably to stop
  // sharing after another window withdraws. Send no values or tokens. Fetch
  // only these two keys after a peer commits, never on a background interval.
  function refreshScores() {
    if (closed) return
    if (!snapshot) { refreshAfterOpen = true; return }
    const [consent] = scope.scoreKeys
    const connection = db
    function notify(key: string) {
      if (typeof window !== "undefined") window.dispatchEvent(new StorageEvent("storage", { key }))
    }
    function unavailable() {
      if (closed || db !== connection) return
      if (!pending.has(consent)) cache.delete(consent)
      if (connection) disconnect(connection)
      notify(consent)
    }
    if (!connection) { unavailable(); return }
    try {
      const tx = connection.transaction(storeName, "readonly")
      const store = tx.objectStore(storeName)
      const marker = store.get([profileKey])
      const reads = scope.scoreKeys.map(key => store.get([profileKey, key]))
      tx.onabort = unavailable
      tx.oncomplete = () => {
        if (closed || db !== connection) return
        const head = marker.result as SavedHead | undefined
        if (!head?.revisions || head.generation !== snapshot.generation) { unavailable(); return }
        let changed: string | undefined
        scope.scoreKeys.forEach((key, i) => {
          if (pending.has(key) || (head.revisions[key] ?? 0) <= (snapshot.revisions[key] ?? 0)) return
          const value = reads[i].result
          if (typeof value === "string") cache.set(key, value)
          else cache.delete(key)
          snapshot.revisions[key] = head.revisions[key]
          changed ??= key
        })
        if (changed) notify(changed)
      }
    } catch { unavailable() }
  }

  function disconnect(connection: IDBDatabase) {
    if (db !== connection) return
    db = undefined
    connection.close()
    if (!closed && !issue) {
      issue = new ArcadeStorageError("disconnected")
      report(onError, issue)
    }
  }

  async function attach() {
    const connection = await connect()
    db = connection
    connection.onversionchange = connection.onclose = () => disconnect(connection)
    return connection
  }

  try {
    scope = keysFor(profileKey)
    if (typeof BroadcastChannel !== "undefined") {
      scores = new BroadcastChannel(database + ".scores." + JSON.stringify(profileKey))
      scores.onmessage = refreshScores
    }
    snapshot = await hydrate(await attach(), profileKey, scope, cache)
    if (refreshAfterOpen) refreshScores()
  } catch (reason) {
    scores?.close()
    db?.close()
    const error = failure(reason)
    report(onError, error)
    throw error
  }

  async function drain() {
    // Install the shared promise before invoking any asynchronous observer.
    await Promise.resolve()
    try {
      if (issue?.code === "conflict") throw issue
      if (!db && !closed && !pending.size) await attach()
      while (pending.size) {
        const batch = new Map(pending)
        const connection = db ?? await attach()
        snapshot = await commit(connection, profileKey, snapshot, batch)
        if (scope.scoreKeys.some(key => batch.has(key))) scores?.postMessage(null)
        // Writes received while the transaction was running stay in the queue.
        for (const [key, raw] of batch) if (pending.get(key) === raw) pending.delete(key)
      }
      issue = undefined
    } catch (reason) {
      const error = failure(reason)
      if (error.code === "disconnected" && db) {
        db.close()
        db = undefined
      }
      const changed = error.code !== issue?.code
      issue = error
      if (changed) report(onError, error)
      throw error
    } finally {
      active = undefined
    }
  }

  function flush() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (active) return active
    if (closed) return Promise.reject(new ArcadeStorageError("closed"))
    active = drain()
    return active
  }

  // Nobody awaits these. drain() has already told the listener and kept what failed in the queue.
  const settled = (run: Promise<void>) => run.then(() => true, () => false)

  function edit(key: string, raw: string | null) {
    if (closed) throw new ArcadeStorageError("closed")
    if (!scope.keys.has(key)) throw new ArcadeStorageError("profile")
    if (issue?.code === "conflict") throw issue
    if ((cache.get(key) ?? null) === raw) return
    if (raw === null) cache.delete(key)
    else cache.set(key, raw)
    pending.set(key, raw)
    if (!active && timer === undefined) {
      timer = setTimeout(() => { void settled(flush()) }, 16)
    }
  }

  return {
    getItem(key) {
      if (closed) throw new ArcadeStorageError("closed")
      return cache.get(key) ?? null
    },
    setItem(key, value) { edit(key, String(value)) },
    removeItem(key) { edit(key, null) },
    flush,
    close() {
      if (closed) return
      const final = flush()
      closed = true
      void settled(final).then(() => {
        scores?.close()
        db?.close()
        db = undefined
        pending.clear()
        cache.clear()
      })
    },
    status() {
      return closed ? "closed" : issue?.code ?? (pending.size ? "pending" : "ready")
    },
  }
}
