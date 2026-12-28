import { useEffect, useState } from "react"
import type { MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { readCodevalancheDesktopModeFromGlobal } from "../../../../lib/desktop/codevalancheDesktopModeClient.ts"

/**
 * Every saved montage belongs to one conversation, and its store answers for that
 * conversation alone. The shelf remembers, for the screens that show them all, where
 * each one lives and what it looks like. It is only a copy: the stores decide, every
 * list read corrects it, and losing it loses no work.
 */
export type ShelfVideo = {
  readonly workspaceId: string
  readonly rootDir: string
  readonly conversationId: string
  readonly id: string
  readonly name: string
  readonly updatedAt: number
  readonly lengthMs: number
  /** Unknown until the montage is saved or opened once on this version. */
  readonly format: MixPlatform | null
  readonly poster: string | null
}
export type ShelfRow = ShelfVideo & { version: 1, scope: string }
const table = "videos"
const listeners = new Set<() => void>()
export const changed = () => { for (const listener of listeners) listener() }

export async function shelf<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, done: (value: T) => void) => void, empty: T): Promise<T> {
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("codevalanche-video-shelf", 1)
      request.onupgradeneeded = () => request.result.createObjectStore(table)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(table, mode)
        let value = empty
        tx.oncomplete = () => resolve(value)
        tx.onabort = () => reject(tx.error)
        work(tx.objectStore(table), next => { value = next })
      })
    } finally { db.close() }
  } catch (error) {
    // eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
    console.debug("[mix] shelf", error)
    return empty
  }
}

/** The remembered videos whose place starts with one of `homes`, last changed first. Reads the shelf alone, no store. */
export function useShelfRows(homes: readonly string[]): readonly ShelfVideo[] {
  const [videos, setVideos] = useState<readonly ShelfVideo[]>([])
  const wanted = JSON.stringify(homes)
  useEffect(() => {
    if (!readCodevalancheDesktopModeFromGlobal().enabled) return
    let live = true
    const starts: string[] = JSON.parse(wanted)
    const read = () => void shelf<ShelfRow[]>("readonly", (store, done) => {
      const all = store.getAll()
      all.onsuccess = () => done(all.result)
    }, []).then(rows => {
      if (live) setVideos(rows.filter(row => starts.some(start => row.scope.startsWith(start))).sort((a, b) => b.updatedAt - a.updatedAt))
    })
    read()
    listeners.add(read)
    return () => { live = false; listeners.delete(read) }
  }, [wanted])
  return videos
}

/** Where the videos of a conversation's whole project begin. */
export function projectHome(scope: string) {
  const [tenantId, userId, workspaceId, rootDir]: string[] = JSON.parse(scope)
  return homeOf(tenantId, userId, workspaceId, rootDir)
}
export const homeOf = (...home: [tenantId: string, userId: string, workspaceId: string, rootDir: string]) => JSON.stringify(home).slice(0, -1) + ","
