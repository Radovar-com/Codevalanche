"use client"
import { useSyncExternalStore } from "react"

/**
 * Mandate 5 Dec 2026, §5b.3: how the transcript shows a turn's activity, a view
 * preference on this computer. "compact" (the default, as T3): routine steps
 * stay folded under one line each, opened on a click. "expanded": every step
 * group opens by itself, for a person who audits every turn. A click on a row
 * still flips that one row either way.
 */
export type CodevalancheTranscriptDensity = "compact" | "expanded"

const KEY = "codevalanche.transcript.density"
const listeners = new Set<() => void>()

function readCodevalancheTranscriptDensity(): CodevalancheTranscriptDensity {
  try { return typeof window !== "undefined" && window.localStorage.getItem(KEY) === "expanded" ? "expanded" : "compact" } catch { return "compact" }
}

export function setCodevalancheTranscriptDensity(density: CodevalancheTranscriptDensity): void {
  try {
    if (density === "expanded") window.localStorage.setItem(KEY, "expanded")
    else window.localStorage.removeItem(KEY)
  } catch {
    // Storage unavailable: the stored density (and so what readers see) did not change.
    return
  }
  for (const listener of [...listeners]) listener()
}

export function useCodevalancheTranscriptDensity(): CodevalancheTranscriptDensity {
  return useSyncExternalStore(listener => {
    listeners.add(listener)
    const storage = (event: StorageEvent) => { if (event.key === KEY) listener() }
    window.addEventListener("storage", storage)
    return () => { listeners.delete(listener); window.removeEventListener("storage", storage) }
  }, readCodevalancheTranscriptDensity, () => "compact")
}
