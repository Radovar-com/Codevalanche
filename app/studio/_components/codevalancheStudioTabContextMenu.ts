"use client"
import { useSyncExternalStore } from "react"

/** A transient request to open the existing row menu, never a persisted action. */
export type CodevalancheStudioTabContextRequest = {
  id: number; tabId: string; workspaceId: string; conversationId: string | null
  kind: "project" | "task"; tenantId: string; ownerId: string; x: number; y: number; origin: HTMLElement | null
}
let sequence = 0
let current: CodevalancheStudioTabContextRequest | null = null
let unclaimedTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()
const read = () => current
const empty = () => null
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
function notify() { for (const listener of listeners) listener() }
export function requestCodevalancheStudioTabContextMenu(value: Omit<CodevalancheStudioTabContextRequest, "id">) {
  if (unclaimedTimer) clearTimeout(unclaimedTimer)
  current = { ...value, id: ++sequence }; const id = current.id
  unclaimedTimer = setTimeout(() => { if (current?.id === id) { finishCodevalancheStudioTabContextMenu(id); window.dispatchEvent(new Event("codevalanche:tab-context-unavailable")) } }, 10_000)
  notify()
}
export function claimCodevalancheStudioTabContextMenu(id: number) { if (current?.id === id && unclaimedTimer) { clearTimeout(unclaimedTimer); unclaimedTimer = null } }
export function finishCodevalancheStudioTabContextMenu(id: number) {
  if (current?.id !== id) return
  if (unclaimedTimer) clearTimeout(unclaimedTimer); unclaimedTimer = null
  current = null; notify()
}
export function useCodevalancheStudioTabContextMenu() { return useSyncExternalStore(subscribe, read, empty) }
