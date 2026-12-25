import { codevalancheStudioResultsPlace } from "./codevalancheStudioResultsPlace.ts"
import { useCodevalancheStudioTeamPlace } from "./codevalancheStudioTeamPlace.ts"

/** The same, for the project on screen and the destination its panel is on. */
export function useCodevalancheStudioResultsPlace(workspaceId: string, panes: { openKinds: readonly string[]; layout: { maximized?: string | null } }, threadOpen: boolean) {
  const [{ destination }] = useCodevalancheStudioTeamPlace(workspaceId)
  return codevalancheStudioResultsPlace({ openKinds: panes.openKinds, maximized: panes.layout.maximized, threadOpen, destination })
}
