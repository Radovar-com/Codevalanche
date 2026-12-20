"use client"

import { useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

/**
 * f72 (21 Nov 2026): how much a screen reader is told about the open
 * conversation, in three levels.
 *
 *   status      approvals, questions, failures, "Working" once, the end.
 *   messages    the same, and the agent's answer is read when it finishes.
 *   everything  the same, and every new step ("Reading files") as it starts.
 *
 * "everything" is the default because it is what the app already said before
 * this choice existed (status and steps), now with the answer added.
 * Kept in this window's `localStorage` and mirrored to the durable renderer
 * preferences, like every other per-person view choice.
 */
export const CODEVALANCHE_SCREEN_READER_LEVELS = ["status", "messages", "everything"] as const
export type CodevalancheScreenReaderLevel = (typeof CODEVALANCHE_SCREEN_READER_LEVELS)[number]
export const CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT: CodevalancheScreenReaderLevel = "everything"
export const CODEVALANCHE_SCREEN_READER_LEVEL_STORAGE_KEY = "codevalanche-studio:screen-reader-level:v1"

const CHANGE_EVENT = "codevalanche:screen-reader-level-changed"

/** Tolerant: anything unreadable is the default. */
export function parseCodevalancheScreenReaderLevel(raw: string | null): CodevalancheScreenReaderLevel {
  return (CODEVALANCHE_SCREEN_READER_LEVELS as readonly string[]).includes(raw ?? "")
    ? raw as CodevalancheScreenReaderLevel
    : CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT
}

function readCodevalancheScreenReaderLevel(): CodevalancheScreenReaderLevel {
  if (typeof window === "undefined") return CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT
  try {
    return parseCodevalancheScreenReaderLevel(window.localStorage.getItem(CODEVALANCHE_SCREEN_READER_LEVEL_STORAGE_KEY))
  } catch {
    return CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT
  }
}

export function writeCodevalancheScreenReaderLevel(level: CodevalancheScreenReaderLevel): void {
  const next = parseCodevalancheScreenReaderLevel(level)
  try { window.localStorage.setItem(CODEVALANCHE_SCREEN_READER_LEVEL_STORAGE_KEY, next) } catch { /* Unsaved: it holds until the page closes. */ }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_SCREEN_READER_LEVEL_STORAGE_KEY, next)
  try { window.dispatchEvent(new Event(CHANGE_EVENT)) } catch { /* No listeners outside a window. */ }
}

function subscribe(listener: () => void): () => void {
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_SCREEN_READER_LEVEL_STORAGE_KEY) listener() }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", storage)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener("storage", storage) }
}

export function useCodevalancheScreenReaderLevel(): CodevalancheScreenReaderLevel {
  return useSyncExternalStore(subscribe, readCodevalancheScreenReaderLevel, () => CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT)
}
