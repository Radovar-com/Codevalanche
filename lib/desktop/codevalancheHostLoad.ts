/**
 * PC resources (BRIEF-RESURSE.md, 18 Dec 2026): the renderer's side of the
 * shell's host-load sampler. The shell measures only while someone watches:
 * `watchCodevalancheHostLoad` takes a lease, renews it every 10 s, hands each
 * snapshot to its listener and gives the lease back when stopped.
 *
 * The shared type is `HostLoadSnapshot` v1. "Force stop" of a heavy run goes
 * through the existing Stop of `heaviest[i].conversationId` (its `runId` is
 * the run that started the process); nothing here ends a process.
 */
import { scheduleQuietStateRead } from "./notifications/observeStateWithQuietFallback.ts"

import {
  HOST_LOAD_LEASE_MS,
  invokeHostLoad,
  subscribeDesktopLoad,
  type DesktopLoadEvents,
  type HostLoadBridge,
  type HostLoadSnapshot,
} from "../generated/contracts/desktop-host/index.ts"

export {
  HOST_LOAD_EVENT,
  parseHostLoadSnapshot,
  type HostLoadDrive,
  type HostLoadHeavyRun,
  type HostLoadLevel,
  type HostLoadRunKind,
  type HostLoadSignal,
  type HostLoadSnapshot,
} from "../generated/contracts/desktop-host/index.ts"

/** Renew with two more chances to retry before Rust expires the lease. */
export const HOST_LOAD_RENEW_MS = Math.floor(HOST_LOAD_LEASE_MS / 3)

export type CodevalancheHostLoadBridge = HostLoadBridge & DesktopLoadEvents

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function isHostLoadBridge(value: unknown): value is CodevalancheHostLoadBridge {
  return isObject(value) && ["watch", "unwatch", "snapshot", "onSnapshot"].every(name => typeof value[name] === "function")
}

/** The bridge in this page, or `null` outside the desktop app (nothing to show then). */
export function readCodevalancheHostLoadBridge(scope: unknown = globalThis): CodevalancheHostLoadBridge | null {
  if (!isObject(scope) || !isObject(scope.codevalancheDesktop)) return null
  const { hostLoad } = scope.codevalancheDesktop
  return isHostLoadBridge(hostLoad) ? hostLoad : null
}

/**
 * Watch the computer's load: every snapshot (the current one first, when the
 * shell has one) goes to `listener`. The returned function stops watching and
 * gives the lease back; once every watcher stops, the shell measures nothing.
 */
export function watchCodevalancheHostLoad(
  bridge: CodevalancheHostLoadBridge,
  listener: (snapshot: HostLoadSnapshot) => void,
  options: {
    readonly renewMs?: number
    /** The renderer's one timer for quiet reads, unless a test drives it. */
    readonly schedule?: typeof scheduleQuietStateRead
    /** The shell keeps its last sample even after its sampler stops. */
    readonly acceptCached?: (snapshot: HostLoadSnapshot) => boolean
  } = {},
): () => void {
  const schedule = options.schedule ?? scheduleQuietStateRead
  const renewMs = options.renewMs ?? HOST_LOAD_RENEW_MS
  let stopped = false
  let watcherId: string | null = null
  let pending = false
  let received = false
  const unsubscribe = subscribeDesktopLoad(bridge, snapshot => {
    if (stopped) return
    received = true
    listener(snapshot)
  })
  function release(watcherId: string) {
    void invokeHostLoad(bridge, "host_load_unwatch", { watcherId }).catch(() => undefined)
  }
  async function lease() {
    if (pending || stopped) return
    pending = true
    const id = watcherId
    let answer
    try {
      answer = await invokeHostLoad(bridge, "host_load_watch", id === null ? null : { watcherId: id })
    } catch {
      // Keep the existing lease ID so the next tick can retry the same watch.
      return
    } finally {
      pending = false
    }
    if (!answer?.ok) return
    watcherId = answer.watcherId
    if (stopped) {
      release(answer.watcherId)
      return
    }
    // A live event can reach the renderer before the initial IPC reply.
    if (id || received) return
    const snapshot = answer.snapshot
    if (snapshot && (!options.acceptCached || options.acceptCached(snapshot))) listener(snapshot)
  }
  // One renewal at a time: each one, when due, books the next.
  let cancelRenewal = () => {}
  const renewLater = () => {
    cancelRenewal = schedule(() => {
      if (stopped) return
      void lease()
      renewLater()
    }, renewMs)
  }
  void lease()
  renewLater()
  return () => {
    if (stopped) return
    stopped = true
    cancelRenewal()
    unsubscribe()
    if (watcherId) release(watcherId)
  }
}
