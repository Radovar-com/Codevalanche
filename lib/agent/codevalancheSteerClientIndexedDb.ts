import type { SteerClientRecord, SteerClientStorage } from "./codevalancheSteerClientOutboxContract.ts"

const storeName = "intents"
const indexName = "namespace-key"
/**
 * A healthy transaction takes milliseconds. The browser's database can stop
 * answering for good, though (WebKitGTK after the app is reopened: every later
 * transaction waits behind one that never ends), and a message being kept there
 * stood in the conversation as sent and went nowhere. Past this it has failed.
 */
const answerTimeoutMs = 5_000

/** Same-origin durable client intent storage. A failed/unsupported strict
 * transaction fails closed. Neither memory nor localStorage is a fallback. */
export class IndexedDbSteerClientStorage implements SteerClientStorage {
  #factory: IDBFactory
  #name: string
  #database: Promise<IDBDatabase> | null = null
  #closed = false
  #timeoutMs: number
  constructor(options: { indexedDB?: IDBFactory; databaseName?: string; timeoutMs?: number } = {}) {
    this.#timeoutMs = options.timeoutMs ?? answerTimeoutMs
    this.#factory = options.indexedDB ?? globalThis.indexedDB
    this.#name = options.databaseName ?? "codevalanche-steer-client-outbox-v1"
    if (!this.#factory) throw new Error("steer_client_storage_unavailable")
  }
  #open(): Promise<IDBDatabase> {
    if (this.#closed) return Promise.reject(new Error("steer_client_storage_closed"))
    if (this.#database) return this.#database
    this.#database = new Promise((resolve, reject) => {
      const request = this.#factory.open(this.#name, 1)
      let rejected = false
      const fail = (reason: string) => { rejected = true; reject(new Error(reason)) }
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(storeName, { keyPath: "key" })
        store.createIndex(indexName, ["namespace", "key"], { unique: true })
      }
      request.onerror = () => fail("steer_client_storage_open_failed")
      request.onblocked = () => fail("steer_client_storage_blocked")
      request.onsuccess = () => {
        const db = request.result
        if (rejected || this.#closed) { db.close(); fail("steer_client_storage_closed"); return }
        db.onversionchange = () => { db.close(); this.#database = null }
        resolve(db)
      }
    })
    return this.#database
  }
  #transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore, done: (result: T) => void, fail: (error: unknown) => void) => void): Promise<T> {
    let abandon: ((error: Error) => void) | null = null, late: Error | null = null
    const answer = this.#run(mode, action, () => late, (abort) => { abandon = abort })
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        late = new Error("steer_client_storage_timeout")
        // Undone, so a write nobody waits for any more is not kept later.
        abandon?.(late)
        reject(late)
      }, this.#timeoutMs)
      answer.then(resolve, reject).finally(() => clearTimeout(timer))
    })
  }
  async #run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore, done: (result: T) => void, fail: (error: unknown) => void) => void,
    late: () => Error | null, started: (abort: (error: unknown) => void) => void): Promise<T> {
    const db = await this.#open()
    if (this.#closed) throw new Error("steer_client_storage_closed")
    const tooLate = late()
    if (tooLate) throw tooLate
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode, mode === "readwrite" ? { durability: "strict" } : undefined)
      let result: T, ready = false, failure: unknown
      tx.oncomplete = () => ready ? resolve(result) : reject(new Error("steer_client_storage_incomplete"))
      tx.onerror = tx.onabort = () => reject(failure ?? new Error("steer_client_storage_transaction_failed"))
      const abort = (error: unknown) => { failure = error; try { tx.abort() } catch { reject(error) } }
      started(abort)
      try {
        if (mode === "readwrite" && tx.durability !== "strict") throw new Error("steer_client_storage_strict_durability_unavailable")
        action(tx.objectStore(storeName), value => { result = value; ready = true }, abort)
      } catch (error) { abort(error) }
    })
  }
  change(key: string, update: (current: SteerClientRecord | null) => SteerClientRecord): Promise<SteerClientRecord> {
    return this.#transaction("readwrite", (store, done, fail) => {
      const request = store.get(key)
      request.onsuccess = () => {
        try {
          const next = update(request.result === undefined ? null : request.result)
          if (!next || next.key !== key) throw new Error("steer_client_storage_key_mismatch")
          // Never expose the caller's mutable object while the put commits.
          const snapshot = structuredClone(next)
          store.put(snapshot)
          done(snapshot)
        } catch (error) {
          // Abort is required even if the get succeeded. The thrown error is
          // represented by the rejected transaction rather than a global event.
          fail(error)
        }
      }
    })
  }
  read(key: string): Promise<SteerClientRecord | null> {
    return this.#transaction("readonly", (store, done) => {
      const request = store.get(key)
      request.onsuccess = () => done(request.result === undefined ? null : request.result)
    })
  }
  page(namespace: string, after: string | null, limit: number): Promise<{ records: SteerClientRecord[]; next: string | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return Promise.reject(new Error("steer_client_invalid_page_limit"))
    return this.#transaction("readonly", (store, done) => {
      // Arrays sort after strings in IndexedDB, including a string containing
      // U+FFFF. This bound avoids prefix leaks and does not scan other owners.
      const range = IDBKeyRange.bound(after === null ? [namespace] : [namespace, after], [namespace, []], after !== null, true)
      const request = store.index(indexName).openCursor(range)
      const records: SteerClientRecord[] = []
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) { done({ records, next: null }); return }
        if (records.length === limit) { done({ records, next: records.at(-1)!.key }); return }
        records.push(cursor.value)
        cursor.continue()
      }
    })
  }
  /** Removes one record; the outbox calls it only for a terminal intent (B3). */
  remove(key: string): Promise<void> {
    return this.#transaction("readwrite", (store, done) => {
      const request = store.delete(key)
      request.onsuccess = () => done(undefined)
    })
  }
  /** Owner lifecycle closes handles; only the outbox's pruning deletes, and only terminal intents. */
  async close() {
    this.#closed = true
    if (this.#database) { try { (await this.#database).close() } finally { this.#database = null } }
  }
}
