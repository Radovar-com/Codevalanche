import { ArcadeError } from "../../../lib/contracts/arcade/errors.ts"
// Keep downloads separate from profile data, saves and leaderboard records.
const database = "codevalanche-arcade-packs"
const store = "content"

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(store)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

async function transaction<T>(
  mode: IDBTransactionMode,
  action: (content: IDBObjectStore) => IDBRequest<T>,
  signal?: AbortSignal,
): Promise<T> {
  const db = await open()
  try {
    signal?.throwIfAborted()
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode)
      const request = action(tx.objectStore(store))
      const cancel = () => {
        try { tx.abort() } catch (error) {
          // InvalidStateError: the commit had already finished, and its own event answers.
          if (!(error instanceof DOMException && error.name === "InvalidStateError")) reject(error)
        }
      }
      signal?.addEventListener("abort", cancel, { once: true })
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", cancel)
        resolve(request.result)
      }
      tx.onabort = () => {
        signal?.removeEventListener("abort", cancel)
        reject(signal?.reason ?? tx.error ?? new ArcadeError("pack_aborted"))
      }
    })
  } finally {
    db.close()
  }
}

export function load(key: string): Promise<unknown> {
  return transaction("readonly", content => content.get(key))
}

export async function save(key: string, value: Blob, signal?: AbortSignal): Promise<void> {
  await transaction("readwrite", content => content.put(value, key), signal)
}

export async function erase(key: string): Promise<void> {
  await transaction("readwrite", content => content.delete(key))
}
