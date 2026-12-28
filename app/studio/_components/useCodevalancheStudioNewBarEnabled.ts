import { useSyncExternalStore } from "react"
import { readCodevalancheStudioNewBarEnabled, readCodevalancheStudioNewBarServerSnapshot, subscribeCodevalancheStudioProjectTabs } from "./codevalancheStudioProjectTabsStore.ts"

export function useCodevalancheStudioNewBarEnabled() {
  return useSyncExternalStore(subscribeCodevalancheStudioProjectTabs, readCodevalancheStudioNewBarEnabled, readCodevalancheStudioNewBarServerSnapshot)
}
