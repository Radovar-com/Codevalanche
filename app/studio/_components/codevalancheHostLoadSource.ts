"use client"

/**
 * Where the screens read this PC's load from (brief "Resursele PC-ului", 18 Dec
 * 2026, contract HostLoadSnapshot v1).
 *
 * The sampler lives in the desktop shell and measures ONLY while somebody
 * watches. So the screens never poll: they `watch` while they are on screen and
 * let go the moment they are not. The sidebar notice watches while the window
 * is visible (and not hidden for a while by the person); the Machine load card
 * watches only while the Activity panel is open with the card shown.
 *
 * The source is a context so Vitrina and the mounted tests can hand in a fake
 * one; the product's default is the desktop adapter. Outside the desktop shell
 * there is no source and both screens draw nothing.
 */

import { createContext, useContext, useEffect, useState } from "react"

import {
  HOST_LOAD_RENEW_MS,
  readCodevalancheHostLoadBridge,
  watchCodevalancheHostLoad,
  type CodevalancheHostLoadBridge,
  type HostLoadDrive,
  type HostLoadHeavyRun,
  type HostLoadLevel,
  type HostLoadSignal,
  type HostLoadSnapshot,
} from "../../../lib/desktop/codevalancheHostLoad.ts"

// The contract's types are the shell adapter's (lib/desktop/codevalancheHostLoad.ts); these names are the screens'.
export type CodevalancheHostLoadLevel = HostLoadLevel
export type CodevalancheHostLoadSignal = HostLoadSignal
export type CodevalancheHostLoadSignalId = "memory" | "cpu" | "disk" | "io"
export type CodevalancheHostLoadDrive = HostLoadDrive
export type CodevalancheHostLoadHeavyRun = HostLoadHeavyRun
export type CodevalancheHostLoadSnapshot = HostLoadSnapshot

export type CodevalancheHostLoadSource = {
  /**
   * Starts (or joins) the measurement for one watcher. The listener receives
   * every snapshot, the first as soon as one exists. The returned function lets
   * go; the last one to let go stops the measurement.
   */
  watch(listener: (snapshot: CodevalancheHostLoadSnapshot) => void): () => void
}

/** One source per shell bridge, so a screen's watch effect does not restart on every render. */
const desktopSources = new WeakMap<CodevalancheHostLoadBridge, CodevalancheHostLoadSource>()

// The sidebar and the Activity card observe the same PC. Only the first reader
// takes a shell lease, and the last reader releases it and drops the sample.
function desktopSource(bridge: CodevalancheHostLoadBridge): CodevalancheHostLoadSource {
  const readers = new Set<(snapshot: HostLoadSnapshot) => void>()
  let stop: (() => void) | null = null
  let latest: HostLoadSnapshot | null = null
  let stoppedAt = 0
  // A new reader can join a live measurement. A previous watch's final sample
  // must not resurrect old pressure or a Stop action after the page resumes.
  const acceptCached = (sample: HostLoadSnapshot) => {
    const age = Date.now() - sample.sampledAt
    return sample.sampledAt > stoppedAt && age >= 0 && age <= HOST_LOAD_RENEW_MS
  }
  return {
    watch(listener) {
      readers.add(listener)
      if (!stop) {
        stop = watchCodevalancheHostLoad(bridge, snapshot => {
          // A queued event from before hiding can arrive on the new subscription.
          if (stoppedAt > 0 && snapshot.sampledAt <= stoppedAt && Date.now() >= stoppedAt) return
          latest = snapshot
          for (const read of readers) read(snapshot)
        }, { acceptCached })
      } else if (latest && acceptCached(latest)) {
        listener(latest)
      }
      return () => {
        if (!readers.delete(listener) || readers.size) return
        stoppedAt = Date.now()
        stop?.()
        stop = null
        latest = null
      }
    },
  }
}

/** The product's source: the shell's sampler through its bridge, or none outside the desktop app. */
function readDesktopHostLoadSource(): CodevalancheHostLoadSource | null {
  const bridge = readCodevalancheHostLoadBridge()
  if (!bridge) return null
  let source = desktopSources.get(bridge)
  if (!source) {
    source = desktopSource(bridge)
    desktopSources.set(bridge, source)
  }
  return source
}

export const CodevalancheHostLoadSourceContext = createContext<CodevalancheHostLoadSource | null | undefined>(undefined)

export function useCodevalancheHostLoadSource(): CodevalancheHostLoadSource | null {
  const provided = useContext(CodevalancheHostLoadSourceContext)
  return provided === undefined ? readDesktopHostLoadSource() : provided
}

/**
 * The latest snapshot while `enabled`; null before the first one or without a
 * source. Disabling (or unmounting) lets go of the measurement at once, and a
 * stale snapshot is not kept for the next time: it would be drawn as now.
 */
export function useCodevalancheHostLoad(enabled: boolean): {
  available: boolean
  snapshot: CodevalancheHostLoadSnapshot | null
} {
  const source = useCodevalancheHostLoadSource()
  const [snapshot, setSnapshot] = useState<CodevalancheHostLoadSnapshot | null>(null)
  useEffect(() => {
    if (!enabled || !source) {
      setSnapshot(null)
      return
    }
    let frozen = false
    let stop: (() => void) | null = null
    const sync = () => {
      if (frozen || document.visibilityState === "hidden") {
        stop?.()
        stop = null
        setSnapshot(null)
      } else if (!stop) {
        let active = true
        const unsubscribe = source.watch(next => {
          if (active) setSnapshot(next)
        })
        stop = () => {
          active = false
          unsubscribe()
        }
      }
    }
    const freeze = () => {
      frozen = true
      sync()
    }
    const resume = () => {
      frozen = false
      sync()
    }
    document.addEventListener("visibilitychange", sync)
    document.addEventListener("freeze", freeze)
    document.addEventListener("resume", resume)
    sync()
    return () => {
      document.removeEventListener("visibilitychange", sync)
      document.removeEventListener("freeze", freeze)
      document.removeEventListener("resume", resume)
      stop?.()
    }
  }, [enabled, source])
  return { available: source !== null, snapshot: enabled ? snapshot : null }
}
