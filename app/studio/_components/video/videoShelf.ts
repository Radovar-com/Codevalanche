import { useEffect } from "react"
import { duration, type MixHistory, type MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { readCodevalancheDesktopModeFromGlobal } from "../../../../lib/desktop/codevalancheDesktopModeClient.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { desktopProjects } from "./desktopProjects.ts"
import { PartialList, withLayers } from "./layerProjects.ts"
import { changed, homeOf, shelf, useShelfRows, type ShelfRow, type ShelfVideo } from "./videoShelfRows.ts"
import { projectStore, type MixLibrary, type MixProjectV2, type MixRecent } from "./storage.ts"

type ShelfProject = { readonly id: string, readonly tenantId?: string, readonly ownerId?: string, readonly rootDir?: string }

function place(scope: string) {
  const [, , workspaceId, rootDir, conversationId]: string[] = JSON.parse(scope)
  return { version: 1 as const, scope, workspaceId, rootDir, conversationId }
}
const within = (scope: string) => IDBKeyRange.bound([scope, ""], [scope, []], false, true)

async function put(scope: string, item: MixRecent, look?: { lengthMs: number, format: MixPlatform, poster: string | null }) {
  await shelf<void>("readwrite", store => {
    const read = store.get([scope, item.id])
    read.onsuccess = () => {
      const before: ShelfRow | undefined = read.result
      const row: ShelfRow = { ...place(scope), id: item.id, name: item.name, updatedAt: item.updatedAt,
        lengthMs: look?.lengthMs ?? before?.lengthMs ?? item.durationMs,
        format: look?.format ?? before?.format ?? null, poster: look?.poster ?? before?.poster ?? null }
      store.put(row, [scope, item.id])
    }
  }, undefined)
  changed()
}

/** The store's own list wins. A list read only in part adds and never removes. */
async function match(scope: string, items: readonly MixRecent[], whole: boolean) {
  const moved = await shelf("readwrite", (store, done) => {
    const read = store.getAll(within(scope))
    read.onsuccess = () => {
      const before = new Map((read.result as ShelfRow[]).map(row => [row.id, row]))
      let moved = false
      for (const item of items) {
        const row = before.get(item.id)
        before.delete(item.id)
        if (row?.updatedAt === item.updatedAt && row.name === item.name) continue
        store.put({ ...place(scope), lengthMs: item.durationMs, format: null, poster: null, ...row,
          id: item.id, name: item.name, updatedAt: item.updatedAt }, [scope, item.id])
        moved = true
      }
      if (whole) for (const id of before.keys()) { store.delete([scope, id]); moved = true }
      done(moved)
    }
  }, false)
  if (moved) changed()
}

// Pictures of a source that was already read. The shelf never opens a video by itself.
const pictures = new WeakMap<File, readonly { time: number, url: string }[]>()
export const rememberPictures = (file: File, list: readonly { time: number, url: string }[]) => { pictures.set(file, list) }
function look(file: File, history: MixHistory, format: MixPlatform) {
  const at = history.present.segments[0].startMs / 1000
  const list = pictures.get(file)
  return { lengthMs: duration(history.present), format, poster: (list?.find(picture => picture.time >= at) ?? list?.[0])?.url ?? null }
}

export const shelveVideo = (scope: string, project: MixProjectV2) => put(scope, project, look(project.file, project.history, project.activePlatform))

/** The same library, and the shelf follows what it does. */
function withShelf(scope: string, library: MixLibrary): MixLibrary {
  return {
    ...library,
    async list(signal) {
      try {
        const items = await library.list(signal)
        void match(scope, items, true)
        return items
      } catch (error) {
        if (error instanceof PartialList) void match(scope, error.items, false)
        throw error
      }
    },
    async save(input, signal) {
      const saved = await library.save(input, signal)
      void put(scope, saved, look(input.file, input.history, input.activePlatform))
      return saved
    },
    async rename(id, revision, name, signal) {
      const renamed = await library.rename(id, revision, name, signal)
      void put(scope, renamed)
      return renamed
    },
    async remove(id, revision, signal) {
      await library.remove(id, revision, signal)
      void shelf<void>("readwrite", store => { store.delete([scope, id]) }, undefined).then(changed)
    },
  }
}
export const videoLibrary = (scope: string) => withShelf(scope, withLayers(scope, desktopProjects(scope)) ?? projectStore(scope))

// One read per conversation and window finds the montages made before the shelf existed.
const visited = new Set<string>()
const PARALLEL_READS = 4
async function visit(scopes: string[], signal: AbortSignal) {
  let next = 0
  await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
    while (!signal.aborted && next < scopes.length) {
      const scope = scopes[next++]
      if (visited.has(scope)) continue
      visited.add(scope)
      try { await videoLibrary(scope).list(signal) }
      catch (error) {
        if (signal.aborted) visited.delete(scope)
        // eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
        else console.debug("[mix] shelf", error)
      }
    }
  }))
}

/** The remembered videos of `homes`; `scopes` names what to look through once. */
function useShelf(homes: readonly string[], scopes: readonly string[]): readonly ShelfVideo[] {
  const places = JSON.stringify(scopes)
  useEffect(() => {
    if (!readCodevalancheDesktopModeFromGlobal().enabled) return
    const lifetime = new AbortController()
    void visit(JSON.parse(places), lifetime.signal)
    return () => lifetime.abort()
  }, [places])
  return useShelfRows(homes)
}

/** The saved videos of these projects, on this computer only, last changed first. */
export function useProjectVideos(projects: readonly ShelfProject[], conversations?: (workspaceId: string) => readonly { readonly id: string }[] | null): readonly ShelfVideo[] {
  const homes = projects.flatMap(({ id, tenantId, ownerId, rootDir }) => tenantId && ownerId && rootDir
    ? [{ id, start: homeOf(tenantId, ownerId, id, rootDir) }] : [])
  // A montage made before the first message stays under the draft.
  return useShelf(homes.map(home => home.start), homes.flatMap(home =>
    [DRAFT_WORKSPACE_CONVERSATION_ID, ...(conversations?.(home.id) ?? []).map(row => row.id)].map(id => home.start + JSON.stringify(id) + "]")))
}

/** The saved videos of one conversation. */
export const useConversationVideos = (scope: string | null) => useShelf(scope ? [scope] : [], scope ? [scope] : [])
