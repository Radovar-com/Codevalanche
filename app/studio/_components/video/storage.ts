import { pack,unpack } from "./layerState.ts"
import { attachOriginals, originals, packOriginals, readOriginals } from "./media/originals.ts"
import { cleanup } from "../../../../lib/desktop/video/cleanup.ts"
import type { MixLibrary, MixRecent } from "../../../../lib/desktop/video/library.ts"
import { decodeEdit, encodeEdit, ensure, projectId, projectName, summary } from "./projectCodec.ts"
import { edits, read, recent, sources, stores, transaction } from "./projectDatabase.ts"

export type { MixLibrary, MixProjectV2, MixRecent } from "../../../../lib/desktop/video/library.ts"

const conflict = "mix_project_conflict"
// Bind live source handles to projects only after a successful creation or open.
// The same File can be explicitly saved as several independent projects.
const bindings = new WeakMap<File, Set<string>>()
function bind(file: File, key: string[]) {
  const keys = bindings.get(file) ?? new Set<string>()
  keys.add(JSON.stringify(key))
  bindings.set(file, keys)
}

async function current(tx: IDBTransaction, [scope, id]: string[], revision?: number) {
  const row: unknown = await read(tx.objectStore(recent).get([scope, id]))
  ensure(row !== undefined, revision === undefined ? "mix_project_missing" : conflict)
  const item = summary(row, scope, id)
  ensure(revision === undefined || item.revision === revision, conflict)
  return item
}

function next(item: MixRecent, name: string) {
  ensure(item.revision + 1 < Number.MAX_SAFE_INTEGER)
  return { ...item, name, revision: item.revision + 1, updatedAt: Math.max(Date.now(), item.updatedAt + 1) }
}

async function payload(tx: IDBTransaction, key: string[], item: MixRecent) {
  const [media, edit] = await Promise.all([
    read(tx.objectStore(sources).get(key)), read(tx.objectStore(edits).get(key)),
  ])
  ensure(media?.version === 2 && media.id === item.id && media.blob instanceof Blob &&
    media.blob.size === item.size && typeof media.filename === "string" && Number.isSafeInteger(media.modified))
  ensure(edit?.version === 2 && edit.id === item.id)
  const parts = readOriginals(media.originals, item.durationMs)
  // Older V2 writers replace the edit row, dropping fields they don't own.
  // Keep the definitive count beside the files and check both when available.
  const count = media.originalCount === undefined ? edit.originalCount : media.originalCount
  ensure(parts?.length === count && (edit.originalCount === undefined || edit.originalCount === count))
  return { media, edit, parts }
}

/** Calling the factory and selecting a file do no I/O. Only save() creates a project. */
export function projectStore(scope: string): MixLibrary {
  ensure(typeof scope === "string" && scope.trim(), "mix_project_scope")
  return {
    async list(signal) {
      return transaction([recent], "readonly", signal, async tx => {
        const range = IDBKeyRange.bound([scope, ""], [scope, []], false, true)
        const rows: unknown[] = await read(tx.objectStore(recent).getAll(range))
        const projects: MixRecent[] = []
        for (const row of rows) {
          // Leave incompatible records untouched.
          void cleanup("recent-project", () => projects.push(summary(row, scope)))
        }
        return projects.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      })
    },
    async open(id, signal) {
      const key = [scope, projectId(id)]
      const { item, media, edit, parts } = await transaction(stores, "readonly", signal, async tx => {
        const item = await current(tx, key)
        return { item, ...await payload(tx, key, item) }
      })
      signal?.throwIfAborted()
      const state = decodeEdit(edit, item.durationMs)
      unpack(state.history,edit.layers)
      const file = new File([media.blob], media.filename, { type: media.blob.type, lastModified: media.modified })
      attachOriginals(file, parts)
      bind(file, key)
      return { ...item, version: 2, file, ...state }
    },
    async save(input, signal) {
      signal?.throwIfAborted()
      const { file, revision, history } = input
      const creating = input.id === undefined
      ensure(creating ? revision === undefined : Number.isSafeInteger(revision) && revision !== undefined && revision > 0, conflict)
      const id = creating ? crypto.randomUUID() : projectId(input.id)
      const key = [scope, id]
      const durationMs = history.sourceDurationMs
      const name = input.name === undefined ? undefined : projectName(input.name)
      const parts = originals(file)
      const edit = { version: 2, id, ...encodeEdit(input), layers:pack(history),
        ...(parts && { originalCount: parts.length }) }
      const result = await transaction(stores, "readwrite", signal, async tx => {
        if (creating) {
          const fallback = Array.from(file.name.replace(/\.[^.]+$/, "").replace(/[\p{Cc}\p{Cs}]/gu, " ").trim())
            .slice(0, 128).join("") || "Mix"
          const item = { id, name: name ?? fallback, revision: 1, updatedAt: Date.now(), durationMs, size: file.size }
          tx.objectStore(sources).add({ version: 2, id, blob: file.slice(0, file.size, file.type),
            filename: file.name, modified: file.lastModified,
            ...(parts && { originalCount: parts.length, originals: packOriginals(file, durationMs) }) }, key)
          tx.objectStore(edits).add(edit, key)
          tx.objectStore(recent).add({ ...item, version: 2, scope }, key)
          return item
        }
        const item = await current(tx, key, revision)
        ensure(bindings.get(file)?.has(JSON.stringify(key)) && item.durationMs === durationMs && item.size === file.size,
          "mix_project_source")
        const prior = await payload(tx, key, item)
        ensure(prior.parts?.length === parts?.length && !prior.parts?.some((p, i) => parts?.[i].id !== p.id),
          "mix_project_source")
        decodeEdit(prior.edit, durationMs)
        const updated = next(item, name ?? item.name)
        tx.objectStore(edits).put(edit, key)
        tx.objectStore(recent).put({ ...updated, version: 2, scope }, key)
        return updated
      })
      if (creating) bind(file, key)
      return result
    },
    async rename(id, revision, name, signal) {
      const key = [scope, projectId(id)]
      ensure(Number.isSafeInteger(revision), conflict)
      return transaction([recent], "readwrite", signal, async tx => {
        const updated = next(await current(tx, key, revision), projectName(name))
        tx.objectStore(recent).put({ ...updated, version: 2, scope }, key)
        return updated
      })
    },
    async remove(id, revision, signal) {
      const key = [scope, projectId(id)]
      ensure(Number.isSafeInteger(revision), conflict)
      await transaction(stores, "readwrite", signal, async tx => {
        await current(tx, key, revision)
        for (const name of stores) tx.objectStore(name).delete(key)
      })
    },
  }
}
