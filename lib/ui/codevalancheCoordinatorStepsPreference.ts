"use client"
import { useSyncExternalStore } from "react"

/** A view preference on this computer: whether the coordinator's chat shows its tool steps. Hidden by default (Maintainer, 30 Oct). */
const KEY = "codevalanche.coordinator.showSteps"
const listeners = new Set<() => void>()

function read(): boolean {
  try { return typeof window !== "undefined" && window.localStorage.getItem(KEY) === "1" } catch { return false }
}

export function useCodevalancheCoordinatorShowSteps(): boolean {
  return useSyncExternalStore(listener => {
    listeners.add(listener)
    const storage = (event: StorageEvent) => { if (event.key === KEY) listener() }
    window.addEventListener("storage", storage)
    return () => { listeners.delete(listener); window.removeEventListener("storage", storage) }
  }, read, () => false)
}
