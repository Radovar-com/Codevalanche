"use client"

import { useSyncExternalStore } from "react"
import type { ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { readStudioEngineProjectOverviewVersion, subscribeStudioEngineProjectOverviews } from "./codevalancheStudioEngineState.ts"
import { useCodevalancheStudioProjectsAttentionStore } from "./useCodevalancheStudioProjectsAttention.ts"

const noSubscription = () => () => {}
const noSnapshot = () => null
const noVersion = () => 0
const noRefresh = () => {}

export function useCodevalancheStudioProjectsOverviewVersion() {
  return useSyncExternalStore(subscribeStudioEngineProjectOverviews, readStudioEngineProjectOverviewVersion, noVersion)
}

/** Each panel selects the view owned by the shared project scope. */
export function useCodevalancheStudioProjectsViews(discovery: ProjectsAttentionDiscovery | null, activePanel: "overview" | "library" | null) {
  const store = useCodevalancheStudioProjectsAttentionStore(discovery)
  const view = activePanel && store?.[activePanel]
  const snapshot = useSyncExternalStore(view ? view.subscribe : noSubscription, view ? view.getSnapshot : noSnapshot, noSnapshot)
  return { snapshot, refresh: view ? view.refresh : noRefresh }
}
