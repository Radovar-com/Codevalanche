"use client"

import { useCallback, useMemo, useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import {
  CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS, parseCodevalancheStudioBoardViews, parseCodevalancheStudioRailOrder,
  serializeCodevalancheStudioBoardViews, withCodevalancheStudioBoardView,
  type CodevalancheStudioBoardPage, type CodevalancheStudioBoardView, type CodevalancheStudioRailSection,
} from "./codevalancheStudioBoardViewFormat.ts"

/**
 * Maintainer, 8 Nov 2026 (1.1.36, bug 5): the List / Tiles choice on the Projects,
 * Missions and Tasks pages is remembered per page and comes back next time,
 * also after a restart. One value for the three pages, kept in this window's
 * `localStorage` and mirrored to the durable renderer preferences (every boot
 * has a new origin, so `localStorage` alone would forget it). The same value
 * keeps the order the sections were dragged into in the left bar.
 */
export const CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY = "codevalanche-studio:board-views:v1"

const CHANGE_EVENT = "codevalanche:board-views-changed"

function readStored(): string | null {
  try { return window.localStorage.getItem(CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY) } catch { return null }
}

export function readCodevalancheStudioBoardView(page: CodevalancheStudioBoardPage): CodevalancheStudioBoardView {
  return parseCodevalancheStudioBoardViews(typeof window === "undefined" ? null : readStored())[page]
}

export function writeCodevalancheStudioBoardView(page: CodevalancheStudioBoardPage, view: CodevalancheStudioBoardView, order = parseCodevalancheStudioRailOrder(readStored())): void {
  const next = serializeCodevalancheStudioBoardViews(withCodevalancheStudioBoardView(parseCodevalancheStudioBoardViews(readStored()), page, view), order)
  try { window.localStorage.setItem(CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY, next) } catch { /* Unsaved: it stays as shown until the page closes. */ }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY, next)
  try { window.dispatchEvent(new Event(CHANGE_EVENT)) } catch { /* No listeners outside a window. */ }
}

export function writeCodevalancheStudioRailOrder(order: readonly CodevalancheStudioRailSection[]): void {
  writeCodevalancheStudioBoardView("projects", readCodevalancheStudioBoardView("projects"), order)
}

function subscribe(listener: () => void): () => void {
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY) listener() }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", storage)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener("storage", storage) }
}

/** The page's remembered view and the way to change it; never reset by navigation. */
export function useCodevalancheStudioBoardView(page: CodevalancheStudioBoardPage):
  readonly [CodevalancheStudioBoardView, (view: CodevalancheStudioBoardView) => void] {
  const view = useSyncExternalStore(subscribe, () => readCodevalancheStudioBoardView(page), () => CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS[page])
  const setView = useCallback((next: CodevalancheStudioBoardView) => writeCodevalancheStudioBoardView(page, next), [page])
  return [view, setView] as const
}

export function useCodevalancheStudioRailOrder(): readonly CodevalancheStudioRailSection[] {
  const raw = useSyncExternalStore(subscribe, readStored, () => null)
  return useMemo(() => parseCodevalancheStudioRailOrder(raw), [raw])
}
