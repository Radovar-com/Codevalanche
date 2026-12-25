import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import type { CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY,
  parseCodevalancheStudioProjectTabs,
  removeCodevalancheStudioWorkspaceTabs,
  type CodevalancheStudioProjectTabsState,
} from "./codevalancheStudioProjectTabsModel.ts"
import { isCodevalancheStudioWorkspaceRemoved, rememberCodevalancheStudioRemovedWorkspace } from "./codevalancheStudioRemovedWorkspaces.ts"

/**
 * The open tabs and the "New bar (test)" switch. Kept like the project icons:
 * this window's `localStorage`, mirrored to the durable renderer preferences so
 * a restart keeps them.
 *
 * The switch is OFF by default. `?bara=noua` turns it on for this browser tab
 * and `?bara=veche` off, so the two bars can be compared without touching the
 * preference. Both are dev-only and live in session storage, because Studio
 * rewrites its own query while it restores a conversation.
 */
export const CODEVALANCHE_STUDIO_PROJECT_TABS_STORAGE_KEY = "codevalanche-studio:project-tabs:v1"
export const CODEVALANCHE_STUDIO_NEW_BAR_STORAGE_KEY = "codevalanche-studio:new-bar:v1"
export const CODEVALANCHE_STUDIO_NEW_BAR_QUERY_PARAM = "bara"
export const CODEVALANCHE_STUDIO_NEW_BAR_DEMO_QUERY_PARAM = "bara-stari"

const SESSION_OVERRIDE_KEY = "codevalanche.dev.newBar"
const SESSION_DEMO_KEY = "codevalanche.dev.newBarDemo"
const CHANGE_EVENT = "codevalanche:project-tabs-changed"
const ON = "1"
const OFF = "0"
/** Maintainer, 2 Nov: the test EXE opens on the new bar; Settings > Appearance turns it off. */
const NEW_BAR_ON_BY_DEFAULT = true

const isDevelopment = () => process.env.NODE_ENV === "development"

function readLocal(key: string): string | null {
  try { return window.localStorage.getItem(key) } catch { return null }
}

function writeDurable(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch { /* Same-boot cache is best effort. */ }
  announceCodevalancheDurableRendererPreference(key, value)
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

function readSession(key: string): string | null {
  try { return window.sessionStorage.getItem(key) } catch { return null }
}

function writeSession(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, value)
  } catch { /* The address still carries it for this navigation. */ }
}

let adoptedSearch: string | null = null

/** Moves what the address asks for into session storage, once per address. */
function adoptDevelopmentQuery() {
  const search = window.location.search
  if (search === adoptedSearch) return
  adoptedSearch = search
  const params = new URLSearchParams(search)
  const asked = params.get(CODEVALANCHE_STUDIO_NEW_BAR_QUERY_PARAM)
  if (asked === "noua" || asked === "veche") writeSession(SESSION_OVERRIDE_KEY, asked)
  if (params.get(CODEVALANCHE_STUDIO_NEW_BAR_DEMO_QUERY_PARAM) === "demo") writeSession(SESSION_DEMO_KEY, ON)
}

export function readCodevalancheStudioNewBarEnabled(): boolean {
  if (typeof window === "undefined") return false
  if (isDevelopment()) {
    adoptDevelopmentQuery()
    const override = readSession(SESSION_OVERRIDE_KEY)
    if (override) return override === "noua"
  }
  const stored = readLocal(CODEVALANCHE_STUDIO_NEW_BAR_STORAGE_KEY)
  return stored === ON || (NEW_BAR_ON_BY_DEFAULT && stored !== OFF)
}

export const readCodevalancheStudioNewBarServerSnapshot = () => false

/** The switch itself: it replaces whatever the address asked for. */
export function writeCodevalancheStudioNewBarEnabled(enabled: boolean) {
  writeSession(SESSION_OVERRIDE_KEY, null)
  writeDurable(CODEVALANCHE_STUDIO_NEW_BAR_STORAGE_KEY, enabled ? ON : OFF)
}

export function readCodevalancheStudioProjectTabsDemoEnabled(): boolean {
  if (typeof window === "undefined" || !isDevelopment()) return false
  adoptDevelopmentQuery()
  return readSession(SESSION_DEMO_KEY) === ON
}

let cache: { raw: string | null; state: CodevalancheStudioProjectTabsState } | null = null

export function readCodevalancheStudioProjectTabs(): CodevalancheStudioProjectTabsState {
  if (typeof window === "undefined") return CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY
  const raw = readLocal(CODEVALANCHE_STUDIO_PROJECT_TABS_STORAGE_KEY)
  if (cache?.raw === raw) return cache.state
  cache = { raw, state: parseCodevalancheStudioProjectTabs(raw) }
  return cache.state
}

export const readCodevalancheStudioProjectTabsServerSnapshot = () => CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY

/** A change that returns the same object writes nothing, so selecting a conversation twice is free. */
export function updateCodevalancheStudioProjectTabs(
  change: (state: CodevalancheStudioProjectTabsState) => CodevalancheStudioProjectTabsState,
) {
  if (typeof window === "undefined") return
  const current = readCodevalancheStudioProjectTabs()
  let next = change(current)
  // 14 Nov 2026 (1.1.69.1, "Test 1167"): a project deleted in this window never
  // gets a tab back, whatever path writes next (a selection still on the old list).
  for (const workspaceId of [...removedWorkspaceIds, ...missingWorkspaceIds]) next = removeCodevalancheStudioWorkspaceTabs(next, workspaceId, "").state
  if (next !== current) writeDurable(CODEVALANCHE_STUDIO_PROJECT_TABS_STORAGE_KEY, JSON.stringify(next))
}

const removedWorkspaceIds = new Set<string>()
/** Projects the saved session named and the server could not find; unlike a deleted one, they can come back. */
const missingWorkspaceIds = new Set<string>()
/**
 * ui-1145 (owner, 9 Nov 2026): a project deleted in this window. Its link is
 * not "still being made" (asked again for seconds); the window goes Home.
 */
export function wasCodevalancheStudioWorkspaceRemoved(workspaceId: string): boolean {
  return removedWorkspaceIds.has(workspaceId) || missingWorkspaceIds.has(workspaceId) || isCodevalancheStudioWorkspaceRemoved(workspaceId)
}

/** Deleted, or already found missing, in this window: the person knows, so it is not told again. */
function isCodevalancheStudioProjectRemovedHere(workspaceId: string): boolean {
  return removedWorkspaceIds.has(workspaceId) || missingWorkspaceIds.has(workspaceId)
}

/**
 * 23 Nov 2026 (retest 1.1.73.6): the saved session still named a project that
 * was deleted (in an earlier run, or by an older version). After the short wait
 * the window stops asking for it and opens without it, instead of going Home to
 * the same saved project again and staying blank.
 */
export function forgetCodevalancheStudioMissingWorkspace(workspaceId: string): void {
  missingWorkspaceIds.add(workspaceId)
}

/** The person opened it from the projects list: its folder is back (a drive connected after the start), and so is its tab. */
export function recallCodevalancheStudioMissingWorkspace(workspaceId: string): void {
  missingWorkspaceIds.delete(workspaceId)
}

/** The event a successful project delete raises; the tab bar answers it (and picks the neighbour). */
export const CODEVALANCHE_STUDIO_WORKSPACE_REMOVED_EVENT = "codevalanche:workspace-removed"

/**
 * 1.1.36, bug 6: a project was deleted. The open tab bar closes its tabs and
 * selects a neighbour (it calls `preventDefault`); with no bar listening (the
 * old bar) the stored tabs are cleaned here, so they never come back as
 * "This project could not be found".
 */
export function announceCodevalancheStudioWorkspaceRemoved(workspaceId: string): void {
  if (typeof window === "undefined") return
  removedWorkspaceIds.add(workspaceId)
  // Bug 9 (5 Dec 2026): every list in every window leaves it out from now on.
  rememberCodevalancheStudioRemovedWorkspace(workspaceId)
  closeCodevalancheStudioWorkspaceTabs(workspaceId)
}

/**
 * MENIURI-24n (T1): an archived project closes its tabs like a deleted one, but
 * is not forgotten: "Bring back" lets its tab open again.
 */
export function announceCodevalancheStudioWorkspaceArchived(workspaceId: string): void {
  if (typeof window === "undefined") return
  closeCodevalancheStudioWorkspaceTabs(workspaceId)
}

function closeCodevalancheStudioWorkspaceTabs(workspaceId: string): void {
  const event = new CustomEvent<{ workspaceId: string }>(CODEVALANCHE_STUDIO_WORKSPACE_REMOVED_EVENT, { detail: { workspaceId }, cancelable: true })
  if (!window.dispatchEvent(event)) return
  updateCodevalancheStudioProjectTabs((current) => removeCodevalancheStudioWorkspaceTabs(current, workspaceId, "").state)
}

export function subscribeCodevalancheStudioProjectTabs(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === CODEVALANCHE_STUDIO_PROJECT_TABS_STORAGE_KEY || event.key === CODEVALANCHE_STUDIO_NEW_BAR_STORAGE_KEY) listener()
  }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", onStorage)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener("storage", onStorage) }
}

/**
 * What Home says about a project that is gone, or null when there is nothing to say: the person deleted it
 * in this window, or nobody confirmed it (`notFound` is the server's own answer, never a read that failed).
 * An id no list or tab ever named may be an old link, so it is only "not found".
 */
export function describeCodevalancheStudioDeletedProject(input: {
  workspaceId: string; notFound: boolean; shown: readonly { id: string; name: string }[]
}): CodevalancheStudioMessage | null {
  const removed = wasCodevalancheStudioWorkspaceRemoved(input.workspaceId)
  if (isCodevalancheStudioProjectRemovedHere(input.workspaceId) || !removed && !input.notFound) return null
  const name = input.shown.find(project => project.id === input.workspaceId)?.name
    ?? readCodevalancheStudioProjectTabs().tabs.find(tab => tab.kind !== "task" && tab.workspaceId === input.workspaceId)?.name
  if (name) return { key: "studio.start.projectDeleted", values: { name } }
  return { key: removed ? "studio.start.projectDeletedUnnamed" : "studio.start.missingProjectTitle" }
}
