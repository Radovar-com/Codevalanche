import {
  applyStudioUiStateRowChanges,
  collectStudioUiStateRowChanges,
  readStudioUiStateRowChanges,
  type StudioUiStateRowChanges,
} from "./studioUiStateRowChanges.ts"

/**
 * What this computer changed and the durable document has not confirmed yet.
 *
 * The browser engine writes `localStorage` to disk seconds after a change, and
 * the document is written at once. An app that is killed in between comes back
 * with an older cache: a project made just before it had lost what it makes,
 * its icon or its pin, and the next change published the older copy over the
 * saved one. With this note beside the rows, the document can be the one that
 * decides at boot, and only what never reached it goes over it.
 */
type NoteStorage = Pick<Storage, "getItem" | "setItem">
type UnsentChanges = Record<string, StudioUiStateRowChanges>

const PREFIX = "codevalanche-studio:ui-state-unsent-changes:v1:"
/** Each list as this window last knew it; a change is told by comparing with it. */
let known = new Map<string, string | null>()

/** Null for a cache this build has not followed: it may be ahead of the document without saying so. */
function readChanges(storage: NoteStorage, self: string): UnsentChanges | null {
  try {
    const kept: unknown = JSON.parse(storage.getItem(PREFIX + self) ?? "null")
    if (!kept || typeof kept !== "object" || Array.isArray(kept)) return null
    const changes: UnsentChanges = {}
    for (const [key, value] of Object.entries(kept)) {
      const rows = readStudioUiStateRowChanges(value)
      if (rows) changes[key] = rows
    }
    return changes
  } catch {
    return null
  }
}

/** False when the storage refused. It keeps the older note: more changes than needed go over the document, never fewer. */
function keepChanges(storage: NoteStorage, self: string, changes: UnsentChanges): boolean {
  try {
    storage.setItem(PREFIX + self, JSON.stringify(changes))
    return true
  } catch {
    return false
  }
}

/** The saved value with what never reached it, or null when the cache has to stay as it is. */
export function savedStudioUiStateWithUnsent(storage: NoteStorage, self: string, key: string, saved: string | null): string | null {
  const changes = readChanges(storage, self)
  if (!changes || saved === null) return null
  const own = changes[key]
  return own ? applyStudioUiStateRowChanges(key, saved, own) : saved
}

/**
 * From here on every change of these lists in this window is followed; with none, nothing is.
 *
 * `seen` is what the document holds in a list, or undefined when nobody could read it. At the first start that
 * follows this cache, a list that may hold more than the document is sent once, and noted until it is saved:
 * from the next start the document decides.
 */
export function followStudioUiStateChanges(
  storage: NoteStorage, self: string, keys: readonly string[], seen: (key: string) => string | null | undefined,
): void {
  const first = readChanges(storage, self) === null
  known = new Map(keys.map((key) => {
    const cached = storage.getItem(key)
    return [key, first && cached !== null && seen(key) !== null && seen(key) !== cached ? null : cached]
  }))
}

/** A late read answered: what the document holds in a list is what this window's next value is compared with. */
export function knowSavedStudioUiState(key: string, saved: string | null): void {
  if (known.has(key)) known.set(key, saved)
}

/** A list changed and its save has not been confirmed. */
export function noteUnsentStudioUiStateChange(storage: NoteStorage, self: string, key: string, value: string | null): void {
  if (!known.has(key)) return
  const previous = known.get(key) ?? null
  if (previous === value) return
  known.set(key, value)
  const changes = readChanges(storage, self) ?? {}
  // The same rows in another order have no row to name: the whole value is the change.
  const rows = collectStudioUiStateRowChanges(key, previous, value, changes[key] ?? null)
  changes[key] = rows && rows !== changes[key] ? rows : { shape: "whole", rows: [value === null ? ["value"] : ["value", value]] }
  keepChanges(storage, self, changes)
}

/** The document answered that it holds this value. A list changed again meanwhile keeps its note. */
export function confirmStudioUiStateChange(storage: NoteStorage, self: string, key: string, value: string | null): void {
  const changes = readChanges(storage, self)
  if (!changes?.[key] || storage.getItem(key) !== value) return
  delete changes[key]
  keepChanges(storage, self, changes)
}

/** The page begins to listen: the cache is followed, and these lists changed before it did. */
export function changedStudioUiStateSinceBoot(storage: NoteStorage, self: string): Array<[key: string, value: string | null]> {
  if (known.size > 0 && !readChanges(storage, self)) keepChanges(storage, self, {})
  return [...known].flatMap(([key, value]) => {
    const now = storage.getItem(key)
    return now === value ? [] : [[key, now] as [string, string | null]]
  })
}
