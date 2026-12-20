"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"
import { mutateConversation } from "./codevalancheStudioConversationData.ts"

type PinSnapshot = { pinned: boolean; error: boolean }
type PinEntry = {
  snapshot: PinSnapshot
  committed: boolean
  canonical: boolean
  pending: number
  sequence: number
  listeners: Set<() => void>
}
const entries = new Map<string, PinEntry>()

function publish(entry: PinEntry, snapshot: PinSnapshot) {
  entry.snapshot = snapshot
  for (const listener of entry.listeners) listener()
}

export function useCodevalancheConversationPin(input: { workspaceId: string; conversationId: string; pinned: boolean }) {
  const key = JSON.stringify([input.workspaceId, input.conversationId])
  const entry = useMemo(() => {
    let value = typeof window === "undefined" ? undefined : entries.get(key)
    if (!value) {
      value = { snapshot: { pinned: input.pinned, error: false }, committed: input.pinned, canonical: input.pinned, pending: 0, sequence: 0, listeners: new Set() }
      if (typeof window !== "undefined") entries.set(key, value)
    }
    return value
  }, [key])
  function releaseUnusedEntry() {
    queueMicrotask(() => { if (!entry.listeners.size && entry.pending === 0 && entries.get(key) === entry) entries.delete(key) })
  }
  const snapshot = useSyncExternalStore(
    listener => { entry.listeners.add(listener); return () => { entry.listeners.delete(listener); releaseUnusedEntry() } },
    () => entry.snapshot,
    () => entry.snapshot,
  )
  useEffect(() => {
    if (entry.canonical === input.pinned) return
    entry.canonical = input.pinned
    if (entry.pending === 0) {
      entry.committed = input.pinned
      publish(entry, { pinned: input.pinned, error: false })
    }
  }, [entry, input.pinned])
  async function setPinned(pinned: boolean): Promise<boolean> {
    const sequence = ++entry.sequence
    entry.pending += 1
    publish(entry, { pinned, error: false })
    try {
      await mutateConversation({ workspaceId: input.workspaceId, conversationId: input.conversationId, body: { pinned } })
      entry.committed = pinned
      return true
    } catch {
      if (sequence === entry.sequence) publish(entry, { pinned: entry.committed, error: true })
      return false
    } finally {
      entry.pending -= 1
      releaseUnusedEntry()
    }
  }
  return { ...snapshot, setPinned, toggle: () => setPinned(!entry.snapshot.pinned) }
}
