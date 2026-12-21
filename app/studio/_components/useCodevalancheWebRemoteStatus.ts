"use client"

import { useEffect, useSyncExternalStore } from "react"
import { requestCodevalancheWebRemote } from "./codevalancheWebRemoteOwnerClient"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import type { WebRemoteOwnerCommand, WebRemoteOwnerResult, WebRemoteSnapshot } from "@/lib/desktop/codevalancheDesktopWebRemoteContracts"

type Snapshot = Readonly<{ state: WebRemoteSnapshot | null; busy: boolean; error: string | null }>
const WEB_REMOTE_POLL_MS = 15_000
const initial: Snapshot = { state: null, busy: false, error: null }
const store = { snapshot: initial, listeners: new Set<() => void>(), clients: 0, reading: false, generation: 0, stopPolling: null as (() => void) | null }
function publish(snapshot: Snapshot) { store.snapshot = snapshot; for (const listener of [...store.listeners]) listener() }
function subscribe(listener: () => void) { store.listeners.add(listener); return () => { store.listeners.delete(listener) } }
export async function refreshCodevalancheWebRemote(): Promise<void> {
  if (store.reading || store.snapshot.busy) return
  const generation = store.generation
  store.reading = true
  try {
    const result = await requestCodevalancheWebRemote()
    if (generation !== store.generation) return
    if (result.ok && result.state) publish({ state: result.state, busy: false, error: null })
    else publish({ ...store.snapshot, error: result.error ?? "web_remote_unavailable" })
  } finally { store.reading = false }
}
export async function mutateCodevalancheWebRemote(command: WebRemoteOwnerCommand): Promise<WebRemoteOwnerResult> {
  if (store.snapshot.busy) return { ok: false, error: "web_remote_unavailable" }
  ++store.generation
  publish({ ...store.snapshot, busy: true, error: null })
  const result = await requestCodevalancheWebRemote(command)
  publish({ state: result.state ?? store.snapshot.state, busy: false, error: result.ok ? null : result.error ?? "web_remote_unavailable" })
  if (!result.state) void refreshCodevalancheWebRemote()
  return result
}
/** Settings reads on open. The approval dialog joins only while the host is enabled. */
export function useCodevalancheWebRemoteStatus(enabled: boolean, source: "settings" | "approvals" = "settings"): Snapshot {
  const snapshot = useSyncExternalStore(subscribe, () => store.snapshot, () => initial)
  const watch = enabled && (source === "settings" || snapshot.state?.enabled === true)
  useEffect(() => {
    if (!watch) return
    ++store.clients
    // Ș3: one read every 15 s while the window is in front (was every 5 s,
    // hidden or not); hidden, it waits and reads once on return. A second
    // client joins the running poll and reads once for its own screen.
    if (store.stopPolling) void refreshCodevalancheWebRemote()
    else store.stopPolling = startVisibleCompletionScheduledBrowserPoll(refreshCodevalancheWebRemote, WEB_REMOTE_POLL_MS)
    return () => {
      if (--store.clients === 0 && store.stopPolling) { store.stopPolling(); store.stopPolling = null }
    }
  }, [watch])
  return enabled ? snapshot : initial
}
