"use client"

import { useCallback, useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { CODEVALANCHE_STUDIO_TEAM_NO_FILTER } from "./codevalancheStudioTeamModel.ts"
import { parseCodevalancheStudioTeamPlaces, serializeCodevalancheStudioTeamPlaces, type TeamPlace } from "./codevalancheStudioTeamPlacesRecord.ts"

/**
 * F01: where the owner was in each project's panel: its destination, the filter, the reading position and the row
 * they came from. Per project, the most recently used last, kept across restarts like the other preferences.
 * A search is kept while the window lives and is not written: it is the owner's words, not a setting.
 */
const CODEVALANCHE_STUDIO_TEAM_PLACE_STORAGE_KEY = "codevalanche-studio:project-panel:v1"

const DEFAULT: TeamPlace = Object.freeze({ destination: "threads", filter: CODEVALANCHE_STUDIO_TEAM_NO_FILTER, top: 0, row: null })

let places: Map<string, TeamPlace> | null = null
/** What was in the storage when `places` was last read from it or written to it. */
let placesRaw: string | null = null
const listeners = new Set<() => void>()

/** Another window, or a late read of what the account has saved, may have written the storage since. */
function read(): Map<string, TeamPlace> {
  let raw: string | null = null
  try { raw = window.localStorage.getItem(CODEVALANCHE_STUDIO_TEAM_PLACE_STORAGE_KEY) } catch { raw = null }
  if (places && raw === placesRaw) return places
  const earlier = places
  places = parseCodevalancheStudioTeamPlaces(raw)
  placesRaw = raw
  // The searches of this window are not written down.
  for (const [id, place] of earlier ?? []) {
    const now = places.get(id)
    if (now && place.filter.query) places.set(id, { ...now, filter: { ...now.filter, query: place.filter.query } })
  }
  return places
}

function write(workspaceId: string, change: Partial<TeamPlace>): void {
  const current = read()
  const next = { ...current.get(workspaceId) ?? DEFAULT, ...change }
  current.delete(workspaceId)
  current.set(workspaceId, next)
  const value = serializeCodevalancheStudioTeamPlaces(current)
  // A place that could not be written lasts as long as this window, and no other copy is told of it.
  let kept = true
  try { window.localStorage.setItem(CODEVALANCHE_STUDIO_TEAM_PLACE_STORAGE_KEY, value); placesRaw = value } catch { kept = false }
  if (kept) announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_TEAM_PLACE_STORAGE_KEY, value)
  for (const listener of [...listeners]) listener()
}

/** The thread that was open in the project's panel. */
export const readCodevalancheStudioTeamThread = (workspaceId: string) => typeof window === "undefined" ? null : read().get(workspaceId)?.thread ?? null

export function writeCodevalancheStudioTeamThread(workspaceId: string, thread: { conversationId: string; title: string } | null): void {
  const kept = readCodevalancheStudioTeamThread(workspaceId)
  if (kept?.conversationId === thread?.conversationId && kept?.title === thread?.title) return
  write(workspaceId, { thread: thread ? { conversationId: thread.conversationId, title: thread.title } : undefined })
}

function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_TEAM_PLACE_STORAGE_KEY) listener() }
  listeners.add(listener); window.addEventListener("storage", storage)
  return () => { listeners.delete(listener); window.removeEventListener("storage", storage) }
}

export function useCodevalancheStudioTeamPlace(workspaceId: string): readonly [TeamPlace, (change: Partial<TeamPlace>) => void] {
  const place = useSyncExternalStore(subscribe, () => read().get(workspaceId) ?? DEFAULT, () => DEFAULT)
  return [place, useCallback((change: Partial<TeamPlace>) => write(workspaceId, change), [workspaceId])] as const
}
