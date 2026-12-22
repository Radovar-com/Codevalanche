"use client"

import { useSyncExternalStore } from "react"

import {
  readCodevalancheRemotePcsSnapshot,
  subscribeCodevalancheRemotePcs,
  type CodevalancheRemotePcsSnapshot,
} from "./codevalancheRemotePcs.ts"

const SERVER_SNAPSHOT: CodevalancheRemotePcsSnapshot = Object.freeze({ enabled: null, pcs: Object.freeze([]) })

/**
 * The PCs this PC is a client of, shared by every surface that shows them.
 * Watching starts the shared read (every 5 s while the window is visible);
 * the last surface to stop watching stops it.
 */
export function useCodevalancheRemotePcs(): CodevalancheRemotePcsSnapshot {
  return useSyncExternalStore(subscribeCodevalancheRemotePcs, readCodevalancheRemotePcsSnapshot, () => SERVER_SNAPSHOT)
}
