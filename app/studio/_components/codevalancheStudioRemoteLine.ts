import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"

export type RemoteLineKey = "studio.coordinator.remote.ahead" | "studio.coordinator.remote.behind" | "studio.coordinator.remote.fetchFailed"
export function codevalancheStudioRemoteLine(remote: ProjectsOverviewTask["remote"]): { key: RemoteLineKey; values?: Record<string, string | number> }[] {
  if (!remote) return []
  const lines: { key: RemoteLineKey; values?: Record<string, string | number> }[] = []
  for (const direction of ["ahead", "behind"] as const) {
    const count = remote[direction]
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) lines.push({ key: `studio.coordinator.remote.${direction}`, values: { count } })
  }
  if (remote.fetch === "failed") lines.push({ key: "studio.coordinator.remote.fetchFailed" })
  return lines
}
