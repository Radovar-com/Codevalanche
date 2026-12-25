/**
 * Where each conversation's panes are remembered (owner, 14 Oct 2026,
 * afternoon: what is opened from the right-hand bar belongs to the
 * conversation on screen; another conversation shows its own panes, or none).
 *
 * One `localStorage` entry per conversation -- the open panes, their split
 * tree with its ratios and each pane's tab -- and one index naming them, the
 * most recently changed last. Past CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX
 * the oldest conversation's entry goes. Every entry and the index are
 * announced as durable renderer preferences, so the Studio's mirror keeps them
 * in the server-side UI state document and puts them back at the next boot
 * (`studioUiStateDocument.ts`, `isStudioDurableRendererPreferenceKey`); an
 * entry that goes is announced as removed. A value this build cannot read is
 * "no panes", never an error.
 *
 * RETIRED HERE: the morning's one entry per PROJECT (`pane-layout:v1:`). It is
 * not migrated: this build never reads it.
 */
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import {
  CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX,
  CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY,
  CODEVALANCHE_STUDIO_PANE_LAYOUT_STORAGE_PREFIX,
  STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS,
} from "../../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  createEmptyCodevalanchePaneLayout,
  normalizeCodevalanchePaneLayoutDocument,
  serializeCodevalanchePaneLayout,
  type CodevalanchePaneLayout,
} from "./codevalancheStudioPaneLayout.ts"
import { mayPublishStudioUiStateCache } from "./containers/studioUiStateCacheOwner.ts"
import { listCodevalancheStudioPaneKinds, type CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry.ts"

export { CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX, CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY }

/** The conversation whose panes an entry holds. */
export type CodevalancheStudioPaneLayoutScope = { readonly workspaceId: string; readonly conversationId: string }

/** `length`/`key` are optional: with them, entries the index lost are found again and bounded too. */
export type CodevalancheStudioPaneLayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> & Partial<Pick<Storage, "key" | "length">>

type Announce = (key: string, value: string | null) => void

/** `<project>:<conversation>`, each URI-encoded so neither can carry the separator. */
function entryName(scope: CodevalancheStudioPaneLayoutScope): string {
  return `${encodeURIComponent(scope.workspaceId)}:${encodeURIComponent(scope.conversationId)}`
}

export function buildCodevalancheStudioPaneLayoutStorageKey(scope: CodevalancheStudioPaneLayoutScope): string {
  return `${CODEVALANCHE_STUDIO_PANE_LAYOUT_STORAGE_PREFIX}${entryName(scope)}`
}

/** This computer's storage: `localStorage`, or null where there is none (the server render, a blocked store). */
export function resolveCodevalancheStudioPaneLayoutStorage(): CodevalancheStudioPaneLayoutStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** True when the conversation has panes of its own on this computer (open or closed). */
export function hasStoredCodevalancheStudioPaneLayout(
  scope: CodevalancheStudioPaneLayoutScope,
  storage: CodevalancheStudioPaneLayoutStorage | null = resolveCodevalancheStudioPaneLayoutStorage(),
): boolean {
  try {
    return storage?.getItem(buildCodevalancheStudioPaneLayoutStorageKey(scope)) != null
  } catch {
    return false
  }
}

export function readCodevalancheStudioPaneLayout(
  scope: CodevalancheStudioPaneLayoutScope | null,
  storage: CodevalancheStudioPaneLayoutStorage | null = resolveCodevalancheStudioPaneLayoutStorage(),
): CodevalanchePaneLayout<CodevalancheStudioPaneKind> {
  if (!scope || !storage) return createEmptyCodevalanchePaneLayout()
  try {
    const raw = storage.getItem(buildCodevalancheStudioPaneLayoutStorageKey(scope))
    if (!raw) return createEmptyCodevalanchePaneLayout()
    return normalizeCodevalanchePaneLayoutDocument(JSON.parse(raw), listCodevalancheStudioPaneKinds())
  } catch {
    return createEmptyCodevalanchePaneLayout()
  }
}

/** The index: entry names, the most recently changed last. Unreadable is empty. */
function readIndex(storage: CodevalancheStudioPaneLayoutStorage): string[] {
  try {
    const raw = storage.getItem(CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) as { order?: unknown } : null
    if (!Array.isArray(parsed?.order)) return []
    return [...new Set(parsed.order.filter((name): name is string => typeof name === "string" && name.length > 0))]
  } catch {
    return []
  }
}

/** Entries the index does not name (it was lost or never written): they count as the oldest. */
function listUnindexed(storage: CodevalancheStudioPaneLayoutStorage, indexed: ReadonlySet<string>): string[] {
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return []
  const names: string[] = []
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (!key?.startsWith(CODEVALANCHE_STUDIO_PANE_LAYOUT_STORAGE_PREFIX)) continue
      const name = key.slice(CODEVALANCHE_STUDIO_PANE_LAYOUT_STORAGE_PREFIX.length)
      if (!indexed.has(name)) names.push(name)
    }
  } catch {
    return names
  }
  return names
}

function removeEntry(storage: CodevalancheStudioPaneLayoutStorage | null, name: string, announce: Announce) {
  const key = `${CODEVALANCHE_STUDIO_PANE_LAYOUT_STORAGE_PREFIX}${name}`
  try {
    storage?.removeItem(key)
  } catch {
    // A blocked localStorage: the removal below still reaches the mirror.
  }
  announce(key, null)
}

/**
 * Puts `name` last (or takes it out), keeps the most recent conversations
 * within the bound and the index within one durable value, and lets the
 * others' entries go.
 */
function updateIndex(storage: CodevalancheStudioPaneLayoutStorage, name: string, present: boolean, announce: Announce) {
  // Emptied because the saved one was not read: by it every kept conversation looks old and would be let go.
  if (!mayPublishStudioUiStateCache(CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY)) return
  const indexed = readIndex(storage)
  if (present ? indexed[indexed.length - 1] === name : !indexed.includes(name)) return
  let order = [...listUnindexed(storage, new Set(indexed)).filter((entry) => entry !== name), ...indexed.filter((entry) => entry !== name)]
  if (present) order.push(name)
  const dropped: string[] = []
  const serialize = () => JSON.stringify({ schemaVersion: 2, order })
  while (order.length > CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX
    || (order.length > 1 && serialize().length > STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS)) {
    dropped.push(order[0]!)
    order = order.slice(1)
  }
  for (const entry of dropped) removeEntry(storage, entry, announce)
  const value = serialize()
  try {
    storage.setItem(CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY, value)
  } catch {
    // A blocked localStorage costs only this boot's cache; the mirror below still keeps it.
  }
  announce(CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY, value)
}

/** Keeps a conversation's panes; it becomes the most recently changed conversation. */
export function writeCodevalancheStudioPaneLayout(
  scope: CodevalancheStudioPaneLayoutScope | null,
  layout: CodevalanchePaneLayout<CodevalancheStudioPaneKind>,
  storage: CodevalancheStudioPaneLayoutStorage | null = resolveCodevalancheStudioPaneLayoutStorage(),
  announce: Announce = announceCodevalancheDurableRendererPreference,
): void {
  if (!scope) return
  const key = buildCodevalancheStudioPaneLayoutStorageKey(scope)
  const value = JSON.stringify(serializeCodevalanchePaneLayout(layout))
  try {
    if (storage?.getItem(key) === value) return
    storage?.setItem(key, value)
  } catch {
    // A blocked localStorage costs only this boot's cache; the mirror below still keeps it.
  }
  announce(key, value)
  if (storage) updateIndex(storage, entryName(scope), true, announce)
}

/** Forgets a conversation's panes (a New task asked for again, or one that became a conversation). */
export function removeCodevalancheStudioPaneLayout(
  scope: CodevalancheStudioPaneLayoutScope | null,
  storage: CodevalancheStudioPaneLayoutStorage | null = resolveCodevalancheStudioPaneLayoutStorage(),
  announce: Announce = announceCodevalancheDurableRendererPreference,
): void {
  if (!scope) return
  // The durable copy may exist even when this boot's cache is absent or blocked.
  removeEntry(storage, entryName(scope), announce)
  if (storage) updateIndex(storage, entryName(scope), false, announce)
}
