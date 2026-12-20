"use client"

import { useCallback, useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

/**
 * Maintainer, 8 Nov 2026 (1.1.36, bug 5): the List / Tiles choice on the Projects,
 * Missions and Tasks pages is remembered per page and comes back next time,
 * also after a restart. One value for the three pages, kept in this window's
 * `localStorage` and mirrored to the durable renderer preferences (every boot
 * has a new origin, so `localStorage` alone would forget it).
 */
export const CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY = "codevalanche-studio:board-views:v1"

export type CodevalancheStudioBoardPage = "projects" | "missions" | "tasks"
export type CodevalancheStudioBoardView = "grid" | "list"
export type CodevalancheStudioBoardViews = Readonly<Record<CodevalancheStudioBoardPage, CodevalancheStudioBoardView>>

/** What each page shows before anyone chose: as it was before this was remembered. */
export const CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS: CodevalancheStudioBoardViews = { projects: "grid", missions: "list", tasks: "grid" }

const CHANGE_EVENT = "codevalanche:board-views-changed"
const PAGES = Object.keys(CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS) as CodevalancheStudioBoardPage[]

function isView(value: unknown): value is CodevalancheStudioBoardView {
  return value === "grid" || value === "list"
}

/** Tolerant: anything unreadable for a page is that page's default. */
export function parseCodevalancheStudioBoardViews(raw: string | null): CodevalancheStudioBoardViews {
  let parsed: unknown = null
  try { parsed = raw ? JSON.parse(raw) : null } catch { parsed = null }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  const views: Record<CodevalancheStudioBoardPage, CodevalancheStudioBoardView> = { ...CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS }
  for (const page of PAGES) {
    const value = Object.hasOwn(record, page) ? record[page] : undefined
    if (isView(value)) views[page] = value
  }
  return views
}

export function withCodevalancheStudioBoardView(
  views: CodevalancheStudioBoardViews, page: CodevalancheStudioBoardPage, view: CodevalancheStudioBoardView,
): CodevalancheStudioBoardViews {
  return { ...views, [page]: view }
}

export function serializeCodevalancheStudioBoardViews(views: CodevalancheStudioBoardViews): string {
  return JSON.stringify(Object.fromEntries(PAGES.map((page) => [page, views[page]])))
}

function readStored(): string | null {
  try { return window.localStorage.getItem(CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY) } catch { return null }
}

export function readCodevalancheStudioBoardView(page: CodevalancheStudioBoardPage): CodevalancheStudioBoardView {
  return parseCodevalancheStudioBoardViews(typeof window === "undefined" ? null : readStored())[page]
}

export function writeCodevalancheStudioBoardView(page: CodevalancheStudioBoardPage, view: CodevalancheStudioBoardView): void {
  const next = serializeCodevalancheStudioBoardViews(withCodevalancheStudioBoardView(parseCodevalancheStudioBoardViews(readStored()), page, view))
  try { window.localStorage.setItem(CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY, next) } catch { /* Unsaved: it stays as shown until the page closes. */ }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_BOARD_VIEWS_STORAGE_KEY, next)
  try { window.dispatchEvent(new Event(CHANGE_EVENT)) } catch { /* No listeners outside a window. */ }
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
