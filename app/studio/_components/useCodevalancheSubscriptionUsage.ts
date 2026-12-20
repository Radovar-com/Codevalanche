"use client"

import { useSyncExternalStore } from "react"

import {
  getCodevalancheSubscriptionUsageStore,
  type CodevalancheSubscriptionUsageState,
} from "./codevalancheSubscriptionUsageStore.ts"

/**
 * The connected subscription accounts and their usage windows, from the ONE
 * store this window shares. Mounting any number of consumers costs one set of
 * reads: the first consumer starts the store, the last one stops it (timer, wake
 * subscription and any read in flight), and nothing runs while the document is
 * hidden. See `codevalancheSubscriptionUsageStore.ts` for the schedule.
 */
export function useCodevalancheSubscriptionUsage(): CodevalancheSubscriptionUsageState {
  const store = getCodevalancheSubscriptionUsageStore()
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot)
}
