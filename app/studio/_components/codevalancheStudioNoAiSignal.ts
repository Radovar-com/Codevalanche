"use client"
import { useEffect, useSyncExternalStore } from "react"

/**
 * "No AI connected", said once and read everywhere (SPEC-BARA-STANGA "Niciun AI", K7).
 * The chat panel knows it (its model list answered and nothing there can run);
 * the left bar's coordinator card reads the same answer. One cell on
 * globalThis: Next can load this module in more than one chunk.
 */
type Cell = { value: boolean; listeners: Set<() => void> }
const KEY = "__codevalancheStudioNoAiSignal"
function cell(): Cell {
  const host = globalThis as typeof globalThis & { [KEY]?: Cell }
  return host[KEY] ??= { value: false, listeners: new Set() }
}

export function publishCodevalancheStudioNoAi(value: boolean): void {
  const current = cell()
  if (current.value === value) return
  current.value = value
  for (const listener of current.listeners) listener()
}

const subscribe = (listener: () => void) => { const current = cell(); current.listeners.add(listener); return () => { current.listeners.delete(listener) } }
const read = () => cell().value
const readServer = () => false

export function useCodevalancheStudioNoAi(): boolean {
  return useSyncExternalStore(subscribe, read, readServer)
}

/** The panel's answer, once it has one: a list still loading, or a read-only panel, says nothing either way. */
export function usePublishCodevalancheStudioNoAi(input: { noModelNotice: "connect" | null; answered: boolean }): void {
  useEffect(() => { if (input.answered) publishCodevalancheStudioNoAi(input.noModelNotice === "connect") }, [input.noModelNotice, input.answered])
}
