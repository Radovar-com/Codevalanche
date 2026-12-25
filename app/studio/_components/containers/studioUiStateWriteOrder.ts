/**
 * The number of each change to a durable preference.
 *
 * A page that closes sends its last change without waiting for the save before
 * it, so the older one can arrive last. The engine keeps the higher number of
 * the same `writer`. The windows of one installation share the preferences
 * cache, so they share the count too, and it orders their changes as they were
 * made, whichever window sends first. A cleared storage starts another writer.
 */
const STORAGE_KEY = "codevalanche-studio:ui-state-write-order:v1"

export type StudioUiStateRevision = { writer: string; revision: number }

const newWriter = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let own: StudioUiStateRevision | null = null

export function nextStudioUiStateRevision(): StudioUiStateRevision {
  try {
    const kept = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<StudioUiStateRevision> | null
    const next = typeof kept?.writer === "string" && kept.writer && Number.isSafeInteger(kept.revision)
      ? { writer: kept.writer, revision: kept.revision! + 1 } : { writer: newWriter(), revision: 1 }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    return next
  } catch {
    // A storage that refuses leaves this window its own count.
    own = { writer: own?.writer ?? newWriter(), revision: (own?.revision ?? 0) + 1 }
    return own
  }
}

/** What a save says about the values it carries, by name. */
export function studioUiStateWriteOrder(revisions: Iterable<readonly [name: string, revision: StudioUiStateRevision]>) {
  const entries = [...revisions]
  const writer = entries.at(-1)?.[1].writer
  return { writer, revisions: Object.fromEntries(entries.filter(([, own]) => own.writer === writer).map(([name, { revision }]) => [name, revision])) }
}
