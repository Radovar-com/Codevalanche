"use client"

import { useEffect, useState } from "react"

import {
  readCodevalancheHostLoadBridge,
  watchCodevalancheHostLoad,
  type HostLoadSnapshot,
} from "./codevalancheHostLoad.ts"

/**
 * The computer's load while the calling component is mounted and `enabled`
 * (default `true`); `null` before the first snapshot and outside the desktop
 * app. Mount it only where the load is shown: every mounted, enabled caller
 * keeps the shell measuring, and with none the shell measures nothing.
 */
export function useCodevalancheHostLoad(options: { readonly enabled?: boolean } = {}): HostLoadSnapshot | null {
  const enabled = options.enabled ?? true
  const [snapshot, setSnapshot] = useState<HostLoadSnapshot | null>(null)
  useEffect(() => {
    if (!enabled) return
    const bridge = readCodevalancheHostLoadBridge()
    if (!bridge) return
    return watchCodevalancheHostLoad(bridge, setSnapshot)
  }, [enabled])
  return snapshot
}
