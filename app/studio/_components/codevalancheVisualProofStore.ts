export type VisualProofRecord = {
  key: string; workspaceId: string; conversationId: string; runId: string
  status: "captured" | "unavailable" | "deleted"
  url?: string; capturedAt?: string; dataBase64?: string; previousKey?: string
}
export const VISUAL_PROOF_CHANGED = "codevalanche:visual-proof-changed"
const DATABASE = "codevalanche-visual-proof"
export const visualProofKey = (workspaceId: string, conversationId: string, runId: string) => JSON.stringify([workspaceId, conversationId, runId])

async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore("proofs", { keyPath: "key" })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
async function records<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("proofs", mode)
      let request: IDBRequest<T>
      try { request = operation(transaction.objectStore("proofs")) }
      catch (error) { transaction.abort(); reject(error); return }
      transaction.oncomplete = () => resolve(request.result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally { db.close() }
}
export async function readVisualProof(key: string): Promise<VisualProofRecord | undefined> {
  return records("readonly", store => store.get(key))
}
export async function saveVisualProof(record: VisualProofRecord): Promise<void> {
  await records("readwrite", store => store.put(record))
  window.dispatchEvent(new Event(VISUAL_PROOF_CHANGED))
}
export async function previousVisualProof(workspaceId: string, conversationId: string, url: string): Promise<VisualProofRecord | undefined> {
  const all = await records<VisualProofRecord[]>("readonly", store => store.getAll())
  return all.filter(row => row.workspaceId === workspaceId && row.conversationId === conversationId && row.url === url && row.status === "captured")
    .sort((a, b) => (b.capturedAt ?? "").localeCompare(a.capturedAt ?? ""))[0]
}
/** A tombstone prevents a deleted capture from being recreated on transcript refresh. */
export async function deleteVisualProof(record: VisualProofRecord, before?: VisualProofRecord | null): Promise<void> {
  // A comparison is one deletion. A failed write must leave both captures intact.
  await records("readwrite", store => {
    const remove = ({ key, workspaceId, conversationId, runId }: VisualProofRecord) =>
      store.put({ key, workspaceId, conversationId, runId, status: "deleted" })
    if (before) remove(before)
    return remove(record)
  })
  window.dispatchEvent(new Event(VISUAL_PROOF_CHANGED))
}
export function visualProofEnabled(workspaceId: string): boolean {
  try { return localStorage.getItem(`visual-proof:${workspaceId}`) !== "off" } catch { return false }
}
export function setVisualProofEnabled(workspaceId: string, enabled: boolean): void {
  localStorage.setItem(`visual-proof:${workspaceId}`, enabled ? "on" : "off")
  window.dispatchEvent(new Event(VISUAL_PROOF_CHANGED))
}
