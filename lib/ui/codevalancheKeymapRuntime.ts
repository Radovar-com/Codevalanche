"use client"

import { useSyncExternalStore } from "react"
import { readCodevalancheDesktopModeFromGlobal } from "../desktop/codevalancheDesktopModeClient.ts"

import {
  isCodevalancheDesktopMenuKeymapSupported,
  publishCodevalancheDesktopMenuKeymap,
  readCodevalancheDesktopKeymapFromHost,
} from "../desktop/codevalancheDesktopMenuKeymapClient.ts"
import {
  CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY,
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  clearCodevalancheKeyboardBinding,
  normalizeCodevalancheKeyboardKeymap,
  parseStoredCodevalancheKeyboardKeymap,
  serializeCodevalancheKeyboardKeymap,
  setCodevalancheKeyboardBinding,
  type CodevalancheKeyboardBinding,
  type CodevalancheKeyboardKeymap,
} from "./keyboard-keymap.ts"
import { readRenamedWebStorageValue, writeCodevalancheWebStorageItem } from "./codevalancheRenamedWebStorage.ts"

/**
 * The one live copy of the user's keymap.
 *
 * ONE STORE, NOT ONE PER CONSUMER. The settings panel edits it and three Studio
 * handlers read it; if each kept its own parse of localStorage, a rebind would
 * take effect in the panel and not in the handler until a reload -- the exact
 * "it didn't work" the feature exists to avoid. `useSyncExternalStore` gives
 * every consumer the same snapshot and re-renders all of them on a change.
 *
 * SERVER-SAFE. There is no storage on the server, so the snapshot there is the
 * empty keymap -- the shipped bindings, which is what the first paint should
 * describe anyway.
 */

type CodevalancheKeymapStorage = Pick<Storage, "getItem" | "setItem">

const listeners = new Set<() => void>()
let snapshot: CodevalancheKeyboardKeymap = EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP
let started = false
let revision = 0

function readStorage(): CodevalancheKeymapStorage | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function notify(): void {
  for (const listener of listeners) listener()
}

function start(): void {
  if (started || typeof window === "undefined") return
  started = true
  const storage = readStorage()
  snapshot = readCodevalanchePersistedKeymap(storage)
  const hydrationRevision = revision
  // The host already built its menu from its durable keymap. A renderer's
  // not-yet-hydrated cache is not a user edit and must never replace that
  // authority. Only commit() publishes an intentional edit; the revision
  // fence below still lets such an edit outrank this older read.
  void readCodevalancheDesktopKeymapFromHost().then((hostKeymap) => {
    if (hostKeymap.kind !== "success" || revision !== hydrationRevision) return
    applySnapshot(hostKeymap.keymap)
  })
  window.addEventListener("storage", (event) => {
    if (event.key !== CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY) return
    snapshot = parseStoredCodevalancheKeyboardKeymap(event.newValue)
    revision += 1
    notify()
  })
}

/**
 * The keymap this profile actually holds, including one written before
 * `ea39fa1a9` renamed `creator-keymap-v1` to `codevalanche-keymap-v1`.
 *
 * Every rebind the user made survived that rename in the browser profile; this
 * read is what had stopped finding it, so an upgraded install silently reverted
 * to the shipped bindings. Exported so that fallback is provable with a fake
 * storage rather than only readable in the source.
 */
/**
 * The keymap read that answers `null` for bytes this store does not own.
 *
 * The fallback in `codevalancheRenamedWebStorage.ts` may promote a
 * `creator-keymap-v1` value to `codevalanche-keymap-v1` only once the owning
 * store has confirmed the bytes are readable, and
 * `parseStoredCodevalancheKeyboardKeymap` cannot say that: "no bindings" and
 * "not a keymap" are the same answer there. It lives HERE rather than beside
 * that parser because `keyboard-keymap.ts` carries a reviewed SLOC allowance
 * whose content identity is pinned byte for byte; adding to it would have
 * re-opened another lane's review for a helper only this module uses.
 */
function parseStoredKeymapOrNull(
  raw: string | null | undefined,
): CodevalancheKeyboardKeymap | null {
  if (typeof raw !== "string" || raw.trim() === "") return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  return normalizeCodevalancheKeyboardKeymap(parsed)
}

export function readCodevalanchePersistedKeymap(
  storage: CodevalancheKeymapStorage | null,
): CodevalancheKeyboardKeymap {
  return readRenamedWebStorageValue({
    storage,
    key: CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY,
    validate: (raw) => parseStoredKeymapOrNull(raw),
  }) ?? EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP
}

// Desktop writes replace the whole document. Serialize edits and apply each
// one to the host's current bindings, even while the initial read is pending.
let writes = Promise.resolve(true)

function commit(edit: (current: CodevalancheKeyboardKeymap) => CodevalancheKeyboardKeymap): Promise<boolean> {
  start()
  if (!isCodevalancheDesktopMenuKeymapSupported()) {
    if (readCodevalancheDesktopModeFromGlobal().enabled) return Promise.resolve(false)
    applySnapshot(edit(snapshot))
    return Promise.resolve(true)
  }
  writes = writes.then(async () => {
    const current = await readCodevalancheDesktopKeymapFromHost()
    if (current.kind !== "success") return false
    const next = edit(current.keymap)
    if (!await publishCodevalancheDesktopMenuKeymap(next)) return false
    applySnapshot(next)
    return true
  })
  return writes
}

function applySnapshot(next: CodevalancheKeyboardKeymap): void {
  snapshot = next
  revision += 1
  // A full or blocked storage must not lose the change for this session: the snapshot above keeps it.
  writeCodevalancheWebStorageItem(readStorage(), CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY, serializeCodevalancheKeyboardKeymap(next))
  notify()
}

export function readCodevalancheKeymapSnapshot(): CodevalancheKeyboardKeymap {
  start()
  return snapshot
}

function subscribeToCodevalancheKeymap(listener: () => void): () => void {
  start()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setCodevalancheKeymapBinding(
  rowId: string,
  binding: CodevalancheKeyboardBinding,
): Promise<boolean> {
  const normalized = normalizeCodevalancheKeyboardKeymap({ [rowId]: binding })
  if (!Object.hasOwn(normalized, rowId)) return Promise.resolve(false)
  return commit(current => setCodevalancheKeyboardBinding(current, rowId, normalized[rowId]))
}

export function clearCodevalancheKeymapBinding(rowId: string): Promise<boolean> {
  return commit(current => clearCodevalancheKeyboardBinding(current, rowId))
}

export function resetCodevalancheKeymap(): Promise<boolean> {
  return commit(() => EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP)
}

/** The keymap, live. Every rebindable handler and the settings panel use this. */
export function useCodevalancheKeymap(): CodevalancheKeyboardKeymap {
  return useSyncExternalStore(
    subscribeToCodevalancheKeymap,
    readCodevalancheKeymapSnapshot,
    () => EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  )
}
