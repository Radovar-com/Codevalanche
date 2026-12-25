import { useEffect } from "react"
import { subscribeCodevalancheStudioLaunchServers } from "./codevalancheStudioLaunchServers.ts"

/** A server started from the Browser while this Terminal is open gets its tab here at once. */
export function useCodevalancheStudioLaunchServerTabs(adoptHostSessions: () => Promise<unknown>) {
  useEffect(() => subscribeCodevalancheStudioLaunchServers(() => {
    // A list that cannot be read now is read again when the Terminal opens.
    void adoptHostSessions().catch(() => null)
  }), [adoptHostSessions])
}
