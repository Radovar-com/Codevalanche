/**
 * Whose rows the Studio's `localStorage` copy holds.
 *
 * The Studio has one origin per installation, so `localStorage` outlives a
 * sign-in, a sign-out and an account switch, while the durable document is one
 * per account. The values below name that account's own projects and
 * conversations, and each is written back WHOLE: left in place across a switch,
 * the previous account's copy hid the next account's saved one and was then
 * published over it.
 *
 * The cache therefore records its owner. When another account boots, the old
 * owner's copy is set aside for its return and the new account's is put in its
 * place. A boot that could not read what the account has saved is `unread`: its
 * copy starts empty and is not sent, because it would replace rows nobody saw.
 * What the person changes meanwhile is kept row by row
 * (`studioUiStateRowChanges.ts`) and goes over the saved value as soon as one
 * read succeeds, in this boot or in a later one of the same account.
 *
 * A cache from a build that kept no owner belongs to the only identity this
 * computer has had, when the session says there was only one: it stays as it is,
 * because it can be ahead of the document. Otherwise it may be anybody's, so it
 * is only set aside and the document decides.
 */
import {
  CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY,
  STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS,
  STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS,
  STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS,
  isStudioDurableRendererPreferenceKey,
  type StudioAppUiStateDocument,
} from "../../../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE,
  CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY,
} from "../codevalancheStudioSidebarOrganizerModel.ts"
import {
  applyStudioUiStateRowChanges,
  CLEARED_STUDIO_UI_STATE_VALUE as CLEARED,
  collectStudioUiStateRowChanges,
  readStudioUiStateRowChanges,
  type StudioUiStateRowChanges,
} from "./studioUiStateRowChanges.ts"
import {
  beginStudioUiStateNotes,
  changedStudioUiStateSinceBoot,
  confirmStudioUiStateChange,
  followStudioUiStateChanges,
  knowSavedStudioUiState,
  noteUnsentStudioUiStateChange,
  savedStudioUiStateWithUnsent,
} from "./studioUiStateUnsentChanges.ts"
import type { CodevalancheAccountSubject } from "../../../../lib/codevalanche/session/sessionTypes.ts"

type CacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">
type CacheSubject = CodevalancheAccountSubject

const OWNER_KEY = "codevalanche-studio:ui-state-owner:v1"
const SET_ASIDE_PREFIX = "codevalanche-studio:ui-state-set-aside:v1:"
const UNREAD_CHANGES_PREFIX = "codevalanche-studio:ui-state-unread-changes:v1:"
const UNREAD_PREFIX = "unread:"
const UNOWNED_SET_ASIDE_KEY = `${SET_ASIDE_PREFIX}unowned`

/** The preferences whose value is a list or map of one account's projects and conversations. */
const ACCOUNT_ROW_PREFERENCE_KEYS: readonly string[] = [
  "codevalanche-studio:pinned-projects:v1",
  "codevalanche-studio:project-icons:v1",
  "codevalanche-studio:project-kinds:v1",
  "codevalanche-studio:project-folders:v1",
  "codevalanche-studio:archived-projects:v1",
  "codevalanche-studio:archived-project-chats:v1",
  "codevalanche-studio:sidebar-folded-groups:v1",
  "codevalanche-studio:sidebar-task-view:v1",
  "codevalanche-studio:sidebar-task-sort:v1",
  "codevalanche-studio:sidebar-tab:v1",
  "codevalanche-studio:project-tabs:v1",
  "codevalanche-studio:reading-positions:v1",
  "codevalanche-studio:project-panel:v1",
  CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY,
]
const ACCOUNT_CACHE_KEYS = [...ACCOUNT_ROW_PREFERENCE_KEYS, CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY]
const REPORT_CONSENT = "codevalanche.error-reports.consent"
// Switch whole preferences with their owner, without turning them into
// project rows for unread changes, clears or late reads.
const OWNER_COPY_KEYS = [
  REPORT_CONSENT,
  "codevalanche.error-reports.queue",
  "codevalanche.error-reports.sent",
  "codevalanche.error-reports.last",
  "codevalanche-appearance-v1",
  "codevalanche-appearance-first-paint-v1",
  "theme",
  "codevalanche-studio:visual-appearance:v1",
  "codevalanche.studio.activity-inbox.v2",
  "codevalanche-studio:board-views:v1",
  "codevalanche-studio:screen-reader-level:v1",
  "codevalanche-studio:sidebar-width:v1",
  "codevalanche-studio:new-bar:v1",
  ...ACCOUNT_CACHE_KEYS,
]
/** Lists whose saved rows this cache had no room for: what it shows must not be sent over them. */
let unplacedRows = new Set<string>()
/** What the app writes here by itself: a value it made up while the saved one was unread gives way to it. */
const OWN_RECORD_KEYS: ReadonlySet<string> = new Set([
  "codevalanche.analytics.installation",
  "codevalanche.analytics.first-success",
  "codevalanche.error-reports.queue",
  "codevalanche.error-reports.sent",
  "codevalanche.error-reports.last",
])
/** The `unread` owner whose saved organizer was read later in this boot and put in the cache. */
let organizerReadLateFor: string | null = null
/** The `unread` owner whose saved rows were read later in this boot. */
let rowsReadLateFor: string | null = null
/** The preferences this boot shows without having read what is saved there, with the last value seen in each. */
let unreadPreferences = new Map<string, string | null>()
/** Their changes, for the account in `for`; also in the storage, for the next boot. */
let unreadChanges: UnreadChanges | null = null

type UnreadChanges = { for: string; unread: string[]; changes: Record<string, StudioUiStateRowChanges> }

/**
 * Before the Studio mounts. `document` is this subject's durable document, or
 * null when it could not be read. `soleLocalIdentity` is true only when nobody
 * else has used this computer.
 */
export function adoptStudioUiStateCache(
  document: StudioAppUiStateDocument | null,
  subject: CacheSubject,
  storage: CacheStorage,
  soleLocalIdentity: boolean,
): void {
  organizerReadLateFor = null
  rowsReadLateFor = null
  unreadPreferences = new Map()
  unplacedRows = new Set()
  const self = subjectKey(subject)
  followStudioUiStateChanges(storage, self, [], () => null)
  unreadChanges = readUnreadChanges(storage, self)
  const neverRead = new Set(unreadChanges?.unread)
  try {
    adoptRows(document, self, storage, soleLocalIdentity, neverRead)
  } finally {
    if (document) placeReadPreferences(document, storage, neverRead)
    else noteUnreadPreferences(storage, neverRead)
    // Also when the document could not be read: a save may fail as the read did.
    if (storage.getItem(OWNER_KEY) === self) follow(storage, self, (key) => !unplacedRows.has(key) && (document || unreadPreferences.has(key)) ? savedValue(document, key) : undefined)
  }
}

const follow = (storage: CacheStorage, self: string, seen: (key: string) => string | null | undefined) =>
  followStudioUiStateChanges(storage, self, ACCOUNT_ROW_PREFERENCE_KEYS, seen)

function adoptRows(
  document: StudioAppUiStateDocument | null, self: string, storage: CacheStorage, soleLocalIdentity: boolean, neverRead: ReadonlySet<string>,
): void {
  const owner = storage.getItem(OWNER_KEY)
  const durable = (key: string) => savedValue(document, key)
  if (owner === self) {
    // An earlier boot of this account wrote these without having seen the saved ones.
    if (document) for (const key of ACCOUNT_ROW_PREFERENCE_KEYS) {
      if (neverRead.has(key)) place(storage, key, durable(key))
      else placeSavedRows(storage, self, key, durable(key))
    }
    return
  }
  // An empty cache says nothing about what the document that could not be read holds.
  const cacheKnowsNothing = !document && ACCOUNT_CACHE_KEYS.every((key) => storage.getItem(key) === null)
  if (owner === null && soleLocalIdentity && !cacheKnowsNothing) {
    storage.setItem(OWNER_KEY, self)
    for (const key of OWNER_COPY_KEYS) {
      const saved = durable(key)
      if (typeof saved === "string" && holdsNothing(key, storage.getItem(key)) && !holdsNothing(key, saved)) tryWrite(storage, key, saved)
    }
    if (document) for (const key of ACCOUNT_ROW_PREFERENCE_KEYS) placeSavedRows(storage, self, key, durable(key))
    return
  }
  const rows = readRows(storage)
  const setAsideKey = owner === null ? UNOWNED_SET_ASIDE_KEY : owner.startsWith(UNREAD_PREFIX) ? null : SET_ASIDE_PREFIX + owner
  // What only this copy holds: everything while nobody knows whose it is, else
  // the values too long for the old owner's document.
  const irreplaceable = owner === null ? rows : Object.fromEntries(Object.entries(rows).filter(([key, value]) => value.length > durableLimit(key)))
  const setAside = (copy: Record<string, string>) => setAsideKey === null || Object.keys(copy).length === 0 || tryWrite(storage, setAsideKey, JSON.stringify(copy))
  const written = setAside(rows)
  // Said first: a boot that stops half way through starts this over.
  const unread = UNREAD_PREFIX + self
  tryWrite(storage, OWNER_KEY, unread)
  // Every old row leaves before a new one is written: a full storage stops the
  // writes below, and must not leave one account's rows among another's.
  for (const key of OWNER_COPY_KEYS) storage.removeItem(key)
  storage.setItem(OWNER_KEY, unread)
  // There was no room beside the rows themselves; now there may be.
  if (!written && !setAside(rows)) setAside(irreplaceable)
  const kept = readSetAside(storage, SET_ASIDE_PREFIX + self)
  if (!document && !kept) {
    // Still unread, but what the person changed in the last boot is not gone from the screen.
    for (const [key, changes] of Object.entries(unreadChanges?.changes ?? {})) {
      const value = ACCOUNT_ROW_PREFERENCE_KEYS.includes(key) ? applyStudioUiStateRowChanges(key, null, changes) : null
      if (value !== null) tryWrite(storage, key, value)
    }
    return
  }
  const placeAll = () => {
    for (const key of OWNER_COPY_KEYS) {
      const local = document && neverRead.has(key) ? null : kept?.[key]
      // A set-aside opt-in cannot overrule a saved refusal or an unknown
      // answer. A more recent local refusal also stays off.
      const value = key === REPORT_CONSENT && local !== "false" ? durable(key) : local ?? durable(key)
      if (typeof value === "string") storage.setItem(key, value)
    }
    storage.setItem(OWNER_KEY, self)
  }
  try {
    placeAll()
  } catch (error) {
    // No room for both: the old owner's document has the rest of its copy.
    if (!document || owner === null || setAsideKey === null) throw error
    storage.removeItem(setAsideKey)
    if (!setAside(irreplaceable)) throw error
    placeAll()
  }
  storage.removeItem(SET_ASIDE_PREFIX + self)
  // The copy set aside may be as old as any cache.
  if (document && kept) for (const key of ACCOUNT_ROW_PREFERENCE_KEYS) placeSavedRows(storage, self, key, durable(key))
}

/** An app that was killed comes back with an older cache than the document it had already saved. */
function placeSavedRows(storage: CacheStorage, self: string, key: string, saved: string | null): void {
  const cached = storage.getItem(key)
  // Too long for the document: this copy is the only one.
  if (cached !== null && cached.length > durableLimit(key)) return
  const value = savedStudioUiStateWithUnsent(storage, self, key, saved)
  if (value !== null && value !== cached && !tryWrite(storage, key, value)) unplacedRows.add(key)
}

/** The preferences of the app itself an earlier boot of this account showed unread; rows are placed with their owner. */
function placeReadPreferences(document: StudioAppUiStateDocument, storage: CacheStorage, neverRead: ReadonlySet<string>): void {
  for (const key of neverRead) {
    const saved = savedValue(document, key)
    if (!ACCOUNT_CACHE_KEYS.includes(key) && saved !== null) tryWrite(storage, key, saved)
  }
  if (!unreadChanges) return
  unreadChanges.unread = []
  keepUnreadChanges(storage)
}

function noteUnreadPreferences(storage: CacheStorage, neverRead: ReadonlySet<string>): void {
  for (const key of [...STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS, CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY]) {
    const cached = storage.getItem(key)
    if (cached === null || neverRead.has(key)) unreadPreferences.set(key, cached)
  }
}

/** Whether something this boot shows still waits for a read of the saved document. */
export function studioUiStateNeedsRead(): boolean {
  return unreadPreferences.size > 0
}

/**
 * The page starts listening. What the app put in the cache by itself since the
 * boot (the appearance it starts with) is not the person's change, and must not
 * pass for the saved one at the next boot.
 */
export function rememberUnreadStudioUiState(): void {
  const self = cacheOwner()?.replace(UNREAD_PREFIX, "")
  if (!self || unreadPreferences.size === 0) return
  for (const key of unreadPreferences.keys()) unreadPreferences.set(key, window.localStorage.getItem(key))
  unreadChanges = { for: self, changes: unreadChanges?.changes ?? {}, unread: [...unreadPreferences.keys()] }
  keepUnreadChanges(window.localStorage)
}

/** A change to a preference that may not be sent yet: only its own rows are kept, for the read to come. */
export function keepUnreadStudioUiStateChange(key: string, value: string | null): void {
  const owner = cacheOwner()
  if (!owner || !unreadPreferences.has(key)) return
  const self = owner.replace(UNREAD_PREFIX, "")
  const kept = unreadChanges?.for === self ? unreadChanges : { for: self, unread: [], changes: {} }
  // Clearing a setting is the whole of it; clearing a list takes out the rows this window showed.
  const cleared = value === null && !ACCOUNT_CACHE_KEYS.includes(key)
  const changes = cleared ? CLEARED : collectStudioUiStateRowChanges(key, unreadPreferences.get(key) ?? null, value, kept.changes[key] ?? null)
  unreadPreferences.set(key, value)
  if (changes && !OWN_RECORD_KEYS.has(key)) kept.changes[key] = changes
  unreadChanges = { ...kept, unread: [...unreadPreferences.keys()] }
  keepUnreadChanges(window.localStorage)
}

/** A value is about to be sent to the document. */
export function noteStudioUiStateSend(key: string, value: string | null): void {
  const owner = cacheOwner()
  if (owner && !owner.startsWith(UNREAD_PREFIX)) noteUnsentStudioUiStateChange(window.localStorage, owner, key, value)
}

/** The document holds it. */
export function noteStudioUiStateSaved(key: string, value: string | null): void {
  const owner = cacheOwner()
  if (owner && !owner.startsWith(UNREAD_PREFIX)) confirmStudioUiStateChange(window.localStorage, owner, key, value)
}

/** What the person changed between the boot and the moment the page began to listen. */
export function studioUiStateChangedSinceBoot(): PlacedPreference[] {
  const owner = cacheOwner()
  return owner && !owner.startsWith(UNREAD_PREFIX) ? changedStudioUiStateSinceBoot(window.localStorage, owner) : []
}

type PlacedPreference = [key: string, value: string | null]
type SettledPreferences = { placed: PlacedPreference[]; toSend: PlacedPreference[] }

/**
 * After a read that succeeded: the saved values take their place in the cache
 * and the kept changes go over them. Answers what is new in the cache and the
 * values that differ from the saved ones and now have to be sent. Without a document, only when nothing is
 * unread: the changes an earlier boot left.
 */
export function settleUnreadStudioUiState(document: StudioAppUiStateDocument | null): SettledPreferences {
  const settled: SettledPreferences = { placed: [], toSend: [] }
  const owner = cacheOwner()
  const self = owner?.replace(UNREAD_PREFIX, "")
  if (!owner || !self || (document ? self !== subjectKey(document) : unreadPreferences.size > 0)) return settled
  const storage = window.localStorage
  const changes = unreadChanges?.for === self ? unreadChanges.changes : {}
  const read = new Map<string, string | null>()
  for (const key of new Set([...unreadPreferences.keys(), ...Object.keys(changes)])) {
    const saved = unreadPreferences.has(key) ? savedValue(document, key) : storage.getItem(key)
    const change = changes[key]
    if (unreadPreferences.has(key)) read.set(key, saved)
    // Nothing saved: what the app started with is the first value.
    const base = saved ?? (ACCOUNT_CACHE_KEYS.includes(key) ? null : storage.getItem(key))
    const value = change ? applyStudioUiStateRowChanges(key, base, change) : base
    // A cache that refuses a row leaves everything as unread as it was.
    if (value !== storage.getItem(key)) {
      if (!place(storage, key, value)) return { placed: settled.placed, toSend: [] }
      settled.placed.push([key, value])
    }
    if (value !== saved || change) settled.toSend.push([key, value])
  }
  unreadPreferences = new Map()
  unreadChanges = null
  // Kept by a storage that refuses: applied again, to the same end.
  place(storage, UNREAD_CHANGES_PREFIX + self, null)
  if (owner !== self) {
    adoptLateStudioSidebarOrganizer(document)
    // An organizer written before the read stays unsent, so the cache stays `unread` for the next boot.
    if (organizerReadLateFor !== owner || !tryWrite(storage, OWNER_KEY, self)) rowsReadLateFor = owner
    else {
      follow(storage, self, (key) => storage.getItem(key))
      beginStudioUiStateNotes(storage, self)
    }
  }
  for (const [key, saved] of read) knowSavedStudioUiState(key, saved)
  return settled
}

/**
 * The sidebar reads the document itself after an `unread` boot. From the moment
 * its organizer is in the cache, the sidebar's changes stand on what is saved
 * and may be sent. Only the organizer: the other rows are already on screen
 * without theirs. A cache that refuses it stays unsent.
 */
export function adoptLateStudioSidebarOrganizer(document: StudioAppUiStateDocument | null): void {
  const owner = cacheOwner()
  if (!document || owner !== UNREAD_PREFIX + subjectKey(document)) return
  const storage = window.localStorage
  const key = CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY
  const saved = document.sidebarOrganizerState
  const cached = storage.getItem(key)
  if (typeof saved === "string") {
    // One written before the read never saw the saved copy and must not replace it.
    if (cached !== null ? cached !== saved : !tryWrite(storage, key, saved)) return
  }
  organizerReadLateFor = owner
}

/** False while this boot's copy of a preference stands on nothing that was read. */
export function mayPublishStudioUiStateCache(key: string): boolean {
  if (unreadPreferences.has(key)) return false
  if (!ACCOUNT_CACHE_KEYS.includes(key)) return true
  const owner = cacheOwner()
  if (!owner?.startsWith(UNREAD_PREFIX)) return true
  return owner === (key === CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY ? organizerReadLateFor : rowsReadLateFor)
}

/** Null also when the storage refuses to be read. */
function cacheOwner(): string | null {
  try { return window.localStorage.getItem(OWNER_KEY) } catch { return null }
}

const subjectKey = (subject: CacheSubject) => JSON.stringify([subject.tenantId, subject.userId])

function savedValue(document: StudioAppUiStateDocument | null, key: string): string | null {
  const saved: unknown = key === CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY
    ? document?.sidebarOrganizerState
    : (document?.rendererPreferences as Record<string, unknown> | undefined)?.[key]
  return typeof saved === "string" ? saved : null
}

function readUnreadChanges(storage: CacheStorage, self: string): UnreadChanges | null {
  const kept = readSetAside(storage, UNREAD_CHANGES_PREFIX + self)
  if (!kept) return null
  const changes: UnreadChanges["changes"] = {}
  for (const [key, value] of Object.entries(kept.changes ?? {})) {
    const rows = isStudioDurableRendererPreferenceKey(key) ? readStudioUiStateRowChanges(value) : null
    if (rows) changes[key] = rows
  }
  return { for: self, changes, unread: Array.isArray(kept.unread) ? kept.unread.filter(isStudioDurableRendererPreferenceKey) : [] }
}

/** Best effort: a full storage keeps them only as long as this window. */
function keepUnreadChanges(storage: CacheStorage): void {
  if (!unreadChanges) return
  const { for: self, unread, changes } = unreadChanges
  const key = UNREAD_CHANGES_PREFIX + self
  if (unread.length === 0 && Object.keys(changes).length === 0) storage.removeItem(key)
  else tryWrite(storage, key, JSON.stringify({ unread, changes }))
}

function durableLimit(key: string): number {
  return key === CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY
    ? STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS
    : STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS
}

/** No row, or the shape the Studio writes by itself before anybody arranged anything. */
function holdsNothing(key: string, value: string | null): boolean {
  if (value === null) return true
  try {
    const parsed: unknown = JSON.parse(value)
    if (key !== CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY || !parsed || typeof parsed !== "object") return isEmpty(parsed)
    // The Tasks home is found and remembered without anybody asking for it.
    return Object.entries(parsed).every(([field, entry]) => field === "tasksHomeWorkspaceId" || isEmpty(entry)
      || entry === (CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE as Record<string, unknown>)[field])
  } catch {
    return false
  }
}

function isEmpty(value: unknown): boolean {
  return value === null || value === "" || (typeof value === "object" && Object.values(value).every(isEmpty))
}

function readRows(storage: CacheStorage): Record<string, string> {
  const rows: Record<string, string> = {}
  for (const key of OWNER_COPY_KEYS) {
    const value = storage.getItem(key)
    if (value !== null) rows[key] = value
  }
  return rows
}

function tryWrite(storage: CacheStorage, key: string, value: string): boolean {
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

/** Null takes it out. False when the storage refused. */
function place(storage: CacheStorage, key: string, value: string | null): boolean {
  if (value !== null) return tryWrite(storage, key, value)
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

function readSetAside(storage: CacheStorage, key: string): Record<string, unknown> | null {
  try {
    const rows: unknown = JSON.parse(storage.getItem(key) ?? "null")
    return rows && typeof rows === "object" && !Array.isArray(rows) ? rows as Record<string, unknown> : null
  } catch {
    return null
  }
}
