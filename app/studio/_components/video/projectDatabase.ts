import { cleanup } from "../../../../lib/desktop/video/cleanup.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
// Keep metadata independent of both large payloads. Listing projects never deserializes media.
export const recent = "recent"
export const edits = "edits"
export const sources = "sources"
export const stores = [recent, edits, sources]

function connect(signal?: AbortSignal): Promise<IDBDatabase> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("codevalanche-mix-projects", 1)
    let stopped = false
    function fail(reason: unknown) {
      stopped = true
      signal?.removeEventListener("abort", cancel)
      reject(reason)
    }
    function cancel() { fail(signal?.reason) }
    signal?.addEventListener("abort", cancel, { once: true })
    req.onblocked = () => fail(new MixError("mix_project_blocked"))
    req.onerror = () => fail(req.error)
    req.onupgradeneeded = event => {
      if (stopped || event.oldVersion !== 0) { req.transaction?.abort(); return }
      for (const name of stores) req.result.createObjectStore(name)
    }
    req.onsuccess = () => {
      signal?.removeEventListener("abort", cancel)
      const db = req.result
      if (stopped) { db.close(); return }
      db.onversionchange = () => db.close()
      resolve(db)
    }
  })
}

export function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// Inside work only await IDB requests. Returning a value does not mean the transaction committed.
export async function transaction<T>(names: string[], mode: IDBTransactionMode, signal: AbortSignal | undefined,
  work: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const db = await connect(signal)
  try {
    signal?.throwIfAborted()
    const tx = db.transaction(names, mode, mode === "readwrite" ? { durability: "strict" } : {})
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? signal?.reason ?? new MixError("mix_project_aborted"))
    })
    function cancel() {
      // A late cancellation must not misreport an already committed save.
      void cleanup("transaction", () => tx.abort())
    }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      const [result] = await Promise.all([work(tx), done])
      return result
    } catch (error) {
      cancel()
      await cleanup("transaction", () => done)
      throw signal?.aborted ? signal.reason : error
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  } finally {
    db.close()
  }
}
